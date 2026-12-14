import { describe, expect, it, vi } from "vitest";
import { handleGraphql } from "../src/graphql-compat";

const request = (body: unknown, headers: Record<string, string> = {}) => new Request("https://example.test/graphql", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("GraphQL D1 compatibility boundary", () => {
  it.each(['/graphql', '/metadata', '/api/graphql', '/api/metadata'])("routes Apollo email lookup with __typename through D1 at %s", async (path) => {
    const queries: string[] = [];
    const env = { CRM_DB: { prepare: (sql: string) => {
      queries.push(sql);
      return { bind: () => ({ first: async () => null }) };
    } } } as never;
    const response = await handleGraphql(new Request(`https://example.test${path}`, {
      method: 'POST', headers: { 'content-type':'application/json' }, body: JSON.stringify({
        operationName: 'CheckUserExists', variables: { email: 'new-user@example.invalid' },
        query: 'query CheckUserExists($email: String!) { checkUserExists(email: $email) { exists availableWorkspacesCount isEmailVerified __typename } }',
      }),
    }), env);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ data: { checkUserExists: { exists:false, availableWorkspacesCount:0, isEmailVerified:false } } });
    expect(queries.some(sql => sql.includes('native_users'))).toBe(true);
  });

  it('does not treat __typename on a protected CRM query as public introspection', async () => {
    const response = await handleGraphql(request({ operationName:'FindManyPeople', query:'query FindManyPeople { people { id __typename } }' }), {} as never);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({errors:[{message:'unauthorized',extensions:{code:'UNAUTHENTICATED'}}]});
  });

  it('still recognizes an actual introspection field', async () => {
    const response = await handleGraphql(request({ query:'query Schema { __schema { queryType { name } } }' }), {} as never);
    expect(await response?.json()).toMatchObject({ data:{ __schema:{ queryType:{name:'Query'} } } });
  });

  it('returns valid same-origin workspace URLs to the Apollo welcome client', async () => {
    const env = { CRM_DB:{ prepare:() => ({ bind:() => ({ first:async()=>null }) }) } } as never;
    const response = await handleGraphql(request({ operationName:'GetPublicWorkspaceDataByDomain', variables:{ origin:'https://example.test' }, query:'query GetPublicWorkspaceDataByDomain { getPublicWorkspaceDataByDomain { displayName workspaceUrls { subdomainUrl customUrl __typename } __typename } }' }), env);
    const body = await response!.json() as {data:{getPublicWorkspaceDataByDomain:{workspaceUrls:{subdomainUrl:string}}}};
    expect(new URL(body.data.getPublicWorkspaceDataByDomain.workspaceUrls.subdomainUrl).origin).toBe('https://example.test');
  });

  it("rejects requests without a configured identity", async () => {
    const response = await handleGraphql(request({ operationName: "FindManyPeople" }), {} as never);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({errors:[{message:'unauthorized',extensions:{code:'UNAUTHENTICATED'}}]});
  });

  it("returns null for non-GraphQL routes and methods", async () => {
    const env = { OPS_TOKEN: "test-token" } as never;
    expect(await handleGraphql(new Request("https://example.test/api", { method: "GET" }), env)).toBeNull();
  });

  it("serves the authorized metadata event stream from workspace realtime state", async () => {
    const poll=vi.fn().mockResolvedValueOnce({id:1,payload:{eventId:'event-1',action:'create'}}).mockImplementation(()=>new Promise(()=>{}));
    const env={OPS_TOKEN:'test-token',CRM_DB:{prepare:()=>({bind:()=>({first:async()=>({workspaceId:'ws-1'})})})},PUBSUB_DO:{idFromName:(id:string)=>id,get:()=>({poll})}} as never;
    const response = await handleGraphql(new Request("https://example.test/metadata", { method: "GET", headers: { authorization: "Bearer test-token" } }), env);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/event-stream");
    const reader = response?.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toContain('event: ready');
    await reader?.cancel();
  });

  it('rejects unauthenticated metadata event streams',async()=>{
    const response=await handleGraphql(new Request('https://example.test/metadata',{method:'GET',headers:{authorization:'Bearer test-token'}}),{} as never);
    expect(response?.status).toBe(401);
  });

  it('terminates a realtime stream after live membership revocation',async()=>{
    let query=0;
    const env={OPS_TOKEN:'test-token',CRM_DB:{prepare:()=>({bind:()=>({first:async()=>++query===1?{workspaceId:'ws-1'}:null})})},PUBSUB_DO:{idFromName:(id:string)=>id,get:()=>({poll:vi.fn()})}} as never;
    const response=await handleGraphql(new Request('https://example.test/metadata',{method:'GET',headers:{authorization:'Bearer test-token'}}),env);
    const reader=response?.body?.getReader();
    const first=new TextDecoder().decode((await reader?.read())?.value);
    const second=new TextDecoder().decode((await reader?.read())?.value);
    expect(first).toContain('event: ready');
    expect(`${first}${second}`).toContain('event: authorization_revoked');
    expect((await reader?.read())?.done).toBe(true);
  });

  it('replays ordered events after Last-Event-ID and suppresses duplicate cursors',async()=>{
    const replay=vi.fn().mockResolvedValue({events:[{id:7,payload:{eventId:'seven'}},{id:7,payload:{eventId:'duplicate'}},{id:8,payload:{eventId:'eight'}}],latestCursor:8,retentionFloor:1,gap:false,truncated:false});
    const poll=vi.fn().mockImplementation(()=>new Promise(()=>{}));
    const env={OPS_TOKEN:'test-token',CRM_DB:{prepare:()=>({bind:()=>({first:async()=>({workspaceId:'ws-1'})})})},PUBSUB_DO:{idFromName:(id:string)=>id,get:()=>({replay,poll})}} as never;
    const response=await handleGraphql(new Request('https://example.test/metadata',{method:'GET',headers:{authorization:'Bearer test-token','last-event-id':'6'}}),env);
    const reader=response?.body?.getReader();let text='';
    for(let i=0;i<3;i++)text+=new TextDecoder().decode((await reader?.read())?.value);
    await reader?.cancel();
    expect(replay).toHaveBeenCalledWith('workspace:ws-1',6,1000);
    expect(text.match(/id: 7/g)).toHaveLength(1);expect(text.indexOf('id: 7')).toBeLessThan(text.indexOf('id: 8'));
    expect(poll).toHaveBeenCalledWith('workspace:ws-1',8,25000);
  });

  it('requires a full resync when a stale realtime cursor predates retention',async()=>{
    const replay=vi.fn().mockResolvedValue({events:[],latestCursor:25,retentionFloor:20,gap:true,truncated:false});
    const env={OPS_TOKEN:'test-token',CRM_DB:{prepare:()=>({bind:()=>({first:async()=>({workspaceId:'ws-1'})})})},PUBSUB_DO:{idFromName:(id:string)=>id,get:()=>({replay,poll:vi.fn()})}} as never;
    const response=await handleGraphql(new Request('https://example.test/metadata?after=3',{method:'GET',headers:{authorization:'Bearer test-token'}}),env);
    const reader=response?.body?.getReader();let text='';for(;;){const chunk=await reader?.read();if(!chunk||chunk.done)break;text+=new TextDecoder().decode(chunk.value);}
    expect(text).toContain('event: replay_required');expect(text).toContain('"retentionFloor":20');
  });

  it("keeps invite resolution valid before authentication", async () => {
    const env = { CRM_DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } } as never;
    const response = await handleGraphql(request({ operationName: "GetWorkspaceFromInviteHash", variables: { inviteHash: "unknown" } }), env);
    expect(response?.status).toBe(200);
    expect((await response?.json()) as { data: { workspace: unknown } }).toMatchObject({ data: { workspace: null } });
  });

  it("keeps welcome metadata public when a stale session cookie is present", async () => {
    const response = await handleGraphql(
      request({ operationName: "FindMinimalMetadata", query: "query FindMinimalMetadata { findMinimalMetadata { objectMetadataItems { id } } }" }, { cookie: "twenty_session=expired" }),
      {} as never,
    );
    expect(response?.status).toBe(200);
    expect((await response?.json()) as { data: { minimalMetadata: unknown } }).toMatchObject({ data: { minimalMetadata: { objectMetadataItems: [] } } });
  });

  it("returns the exact AI system-prompt root expected by the settings page", async () => {
    const env = {
      OPS_TOKEN: "test-token",
      CRM_DB: {
        prepare: (sql: string) => ({
          bind: () => ({
            first: async () =>
              sql.includes("SELECT workspace_id as workspaceId")
                ? { workspaceId: "workspace-1" }
                : { role: "owner" },
          }),
        }),
      },
    } as never;
    const response = await handleGraphql(
      request({
        operationName: "GetAiSystemPromptPreview",
        query:
          "query GetAiSystemPromptPreview { getAiSystemPromptPreview { sections { title content estimatedTokenCount } estimatedTokenCount } }",
      }, { authorization: "Bearer test-token" }),
      env,
    );
    expect(await response?.json()).toMatchObject({
      data: {
        getAiSystemPromptPreview: {
          sections: [],
          estimatedTokenCount: 0,
        },
      },
    });
  });

  it.each(["SignUp", "SignUpInNewWorkspace", "SignUpInWorkspace"])("refuses %s behind the hub, including invite acceptance", async (operationName) => {
    const db = { prepare: () => { throw new Error("sign-up must not reach D1 behind the hub"); } };
    const response = await handleGraphql(request({ operationName, query: `mutation ${operationName} { x }`, variables: { email: "new@example.test", password: "long-enough-password", workspaceInviteHash: "invite" } }), { HUB_REQUIRED: "true", HUB_LOGIN_URL: "https://hub.example.test/login", ALLOW_PUBLIC_SIGNUP: "true", CRM_DB: db } as never);
    expect(response?.status).toBe(403);
    expect(await response?.json()).toMatchObject({ errors: [{ extensions: { code: "HUB_REQUIRED", hubLoginUrl: "https://hub.example.test/login" } }] });
  });
});
