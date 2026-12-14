import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { authenticatedTwoFactorOperation, createTwoFactorLoginChallenge, publicTwoFactorOperation, twoFactorSummary } from '../src/native-two-factor';
import type { Env } from '../src/types';

let db:DatabaseSync;let env:Env;const user='11111111-1111-4111-8111-111111111111',workspace='22222222-2222-4222-8222-222222222222';
const key=btoa(String.fromCharCode(...new Uint8Array(32).fill(23)));
beforeEach(()=>{db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));const prepare=(sql:string)=>({bind:(...values:unknown[])=>{const statement=db.prepare(sql);return{first:async()=>statement.get(...values as never[])??null,all:async()=>({results:statement.all(...values as never[])}),run:async()=>({success:true,meta:statement.run(...values as never[])})};}});env={INTEGRATION_ENCRYPTION_KEY:key,CRM_DB:{prepare,batch:async(statements:{run:()=>Promise<unknown>}[])=>{db.exec('BEGIN');try{const out=[];for(const statement of statements)out.push(await statement.run());db.exec('COMMIT');return out;}catch(error){db.exec('ROLLBACK');throw error;}}}} as unknown as Env;const now=new Date().toISOString();db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace,'Secure',now);db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run(user,'secure@example.test','hash','salt',now,now);db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?)").run(workspace,`user:${user}`,now);});
afterEach(()=>db.close());
const parse=async(response:Response)=>({status:response.status,...await response.json() as any});
const decode=(input:string)=>{const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';let bits=0,value=0;const out:number[]=[];for(const c of input){value=(value<<5)|alphabet.indexOf(c);bits+=5;if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}}return new Uint8Array(out);};
const otp=async(secret:string,counter:number)=>{const data=new Uint8Array(8);let n=BigInt(counter);for(let i=7;i>=0;i--){data[i]=Number(n&255n);n>>=8n;}const cryptoKey=await crypto.subtle.importKey('raw',decode(secret),{name:'HMAC',hash:'SHA-1'},false,['sign']);const digest=new Uint8Array(await crypto.subtle.sign('HMAC',cryptoKey,data)),offset=digest.at(-1)!&15,binary=((digest[offset]&127)<<24)|(digest[offset+1]<<16)|(digest[offset+2]<<8)|digest[offset+3];return String(binary%1_000_000).padStart(6,'0');};

it('enrolls encrypted TOTP, rejects replay, completes a one-time login challenge, and deletes the method',async()=>{
  const actor={subject:`user:${user}`,email:'secure@example.test'};
  const started=await parse((await authenticatedTwoFactorOperation('initiateOTPProvisioningForAuthenticatedUser',{},env,actor))!);expect(started.status).toBe(200);
  const uri=new URL(started.data.initiateOTPProvisioningForAuthenticatedUser.uri),secret=uri.searchParams.get('secret')!;
  const stored=db.prepare('SELECT encrypted_secret,secret_iv FROM native_two_factor_methods').get() as any;expect(stored.encrypted_secret).not.toContain(secret);expect(stored.secret_iv).toBeTruthy();
  const prior=Math.floor(Date.now()/30_000)-1;
  expect((await parse((await authenticatedTwoFactorOperation('verifyTwoFactorAuthenticationMethodForAuthenticatedUser',{otp:await otp(secret,prior)},env,actor))!)).data.verifyTwoFactorAuthenticationMethodForAuthenticatedUser.success).toBe(true);
  expect(await twoFactorSummary(env,actor.subject)).toMatchObject([{status:'VERIFIED',strategy:'TOTP'}]);
  const challenge=await createTwoFactorLoginChallenge(env,user,workspace);
  expect((await parse((await publicTwoFactorOperation('getAuthTokensFromOTP',{loginToken:challenge.token,otp:'000000'},env))!)).status).toBe(401);
  const login=await parse((await publicTwoFactorOperation('getAuthTokensFromOTP',{loginToken:challenge.token,otp:await otp(secret,Math.floor(Date.now()/30_000))},env))!);expect(login.status).toBe(200);expect(login.headers).toBeUndefined();expect(login.data.getAuthTokensFromOTP.tokens.accessOrWorkspaceAgnosticToken.token).toBeTruthy();
  expect((await parse((await publicTwoFactorOperation('getAuthTokensFromOTP',{loginToken:challenge.token,otp:await otp(secret,Math.floor(Date.now()/30_000))},env))!)).status).toBe(401);
  const id=(await twoFactorSummary(env,actor.subject))[0].twoFactorAuthenticationMethodId;expect((await parse((await authenticatedTwoFactorOperation('deleteTwoFactorAuthenticationMethod',{twoFactorAuthenticationMethodId:id},env,actor))!)).data.deleteTwoFactorAuthenticationMethod.success).toBe(true);expect(await twoFactorSummary(env,actor.subject)).toEqual([]);expect(db.prepare('SELECT revoked_at IS NOT NULL AS revoked FROM native_sessions').get()).toEqual({revoked:1});
});

it('does not expose enrollment for externally managed identities or without encryption',async()=>{expect((await authenticatedTwoFactorOperation('initiateOTPProvisioningForAuthenticatedUser',{},env,{subject:'access:user@example.test'}))!.status).toBe(409);delete env.INTEGRATION_ENCRYPTION_KEY;expect((await authenticatedTwoFactorOperation('initiateOTPProvisioningForAuthenticatedUser',{},env,{subject:`user:${user}`,email:'x'}))!.status).toBe(503);});
