import { readFile, writeFile } from 'node:fs/promises';

const path = new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url);
let source = await readFile(path, 'utf8');
const from = 'u&&(r(u.getPublicWorkspaceDataByDomain.authProviders),a(u.getPublicWorkspaceDataByDomain.authBypassProviders??null),l(u.getPublicWorkspaceDataByDomain))';
const to = 'u&&u.getPublicWorkspaceDataByDomain&&(r(u.getPublicWorkspaceDataByDomain.authProviders??{google:!1,magicLink:!1,password:!0,microsoft:!1,sso:[]}),a(u.getPublicWorkspaceDataByDomain.authBypassProviders??null),l(u.getPublicWorkspaceDataByDomain))';
if (!source.includes(to)) {
  if (!source.includes(from)) throw new Error('Twenty bootstrap expression not found');
  source = source.replace(from, to);
}

// Multiple Apollo clients can report an expired cookie at the same time. A
// soft router transition races workspace route guards and can strand the UI on
// /not-found. Reset the document at the public welcome route and never retain
// /not-found as the post-authentication return path.
const expiredSessionFrom = 'i2(b)&&f(b),n(be.SignInUp)';
const expiredSessionTo = 'b!==be.NotFound&&i2(b)&&f(b),window.location.replace(be.SignInUp)';
if (!source.includes(expiredSessionTo)) {
  if (!source.includes(expiredSessionFrom)) throw new Error('Twenty expired-session redirect expression not found');
  source = source.replace(expiredSessionFrom, expiredSessionTo);
}

// The bundled settings switch persists correctly, but this upstream build has
// no navigation entries marked as advanced. Mark infrastructure-facing pages
// so the switch has an observable, useful effect for authorized admins.
for (const [advancedFrom, advancedTo] of [
  ['path:Fe.ApiWebhooks,Icon:ife,isHidden:!c[rn.API_KEYS_AND_WEBHOOKS]}', 'path:Fe.ApiWebhooks,Icon:ife,isHidden:!c[rn.API_KEYS_AND_WEBHOOKS],isAdvanced:!0}'],
  ['path:Fe.Applications,Icon:W2,isHidden:!c[rn.APPLICATIONS]}', 'path:Fe.Applications,Icon:W2,isHidden:!c[rn.APPLICATIONS],isAdvanced:!0}'],
  ['path:Fe.AI,Icon:Gg,isHidden:!c[rn.AI_SETTINGS]}', 'path:Fe.AI,Icon:Gg,isHidden:!c[rn.AI_SETTINGS],isAdvanced:!0}'],
]) {
  if (!source.includes(advancedTo)) {
    if (!source.includes(advancedFrom)) throw new Error(`Twenty advanced settings entry not found: ${advancedFrom}`);
    source = source.replace(advancedFrom, advancedTo);
  }
}

// This deployment intentionally serves every workspace from one application
// hostname. Twenty otherwise hides its existing create-workspace action behind
// the multi-subdomain feature flag, even though the creation flow and workspace
// switcher work without per-workspace hostnames. Expose only that menu action;
// do not enable the unrelated multi-domain routing mode.
const createWorkspaceFrom = 't&&(0,i.jsx)(et,{LeftIcon:yn,text:n._({id:"kdLGki"}),onClick:A})';
const createWorkspaceTo = '(0,i.jsx)(et,{LeftIcon:yn,text:n._({id:"kdLGki"}),onClick:A})';
if (source.includes(createWorkspaceFrom)) {
  source = source.replace(createWorkspaceFrom, createWorkspaceTo);
}
if (!source.includes(createWorkspaceTo)) {
  throw new Error('Twenty create-workspace menu action not found');
}

// redirectToDefaultDomain intentionally does nothing when the current host is
// already the default host. That is always true for this single-hostname
// Cloudflare deployment, so the visible create-workspace button was a no-op.
// Enter the existing Twenty workspace-creation route with a hard same-origin
// navigation so the authenticated router can select WorkspaceCreation.
const createWorkspaceClickFrom = 'A=()=>{c({pathname:be.SignInUp,searchParams:{action:"create-new-workspace"}})}';
const createWorkspaceClickTo = 'A=()=>{window.location.assign("/welcome?action=create-new-workspace")}';
if (!source.includes(createWorkspaceClickTo)) {
  if (!source.includes(createWorkspaceClickFrom)) throw new Error('Twenty create-workspace click handler not found');
  source = source.replace(createWorkspaceClickFrom, createWorkspaceClickTo);
}

// The top-level router normally sends every authenticated request to the CRM
// router when multi-domain mode is disabled. Preserve the authenticated session
// but let the explicit create-workspace action enter Twenty's auth/onboarding
// router, whose controller selects the WorkspaceCreation step.
const workspaceRouteFrom = 'return e?t?n?(0,i.jsx)(xnt,{}):(0,i.jsx)(Que,{}):(0,i.jsx)(Que,{}):(0,i.jsx)(TNe';
const workspaceRouteTo = 'return e?new URLSearchParams(window.location.search).get("action")==="create-new-workspace"?(0,i.jsx)(xnt,{}):t?n?(0,i.jsx)(xnt,{}):(0,i.jsx)(Que,{}):(0,i.jsx)(Que,{}):(0,i.jsx)(TNe';
if (!source.includes(workspaceRouteTo)) {
  if (!source.includes(workspaceRouteFrom)) throw new Error('Twenty authenticated workspace-creation route guard not found');
  source = source.replace(workspaceRouteFrom, workspaceRouteTo);
}

// The upstream workspace-scoped credential path exchanges the login token and
// reloads the current user, but (unlike the account-level sign-in path) never
// calls the post-authentication navigator. On an explicit create-workspace URL
// that leaves the user on the password step even though authentication worked.
// Advance to the existing WorkspaceCreation screen only for that explicit
// action; ordinary sign-in keeps the upstream behavior unchanged.
const workspaceLoginFrom = 'if(!Ee.data?.getAuthTokensFromLoginToken)throw new Error("No getAuthTokensFromLoginToken result");await Y()}catch(Ee){';
const workspaceLoginTo = 'if(!Ee.data?.getAuthTokensFromLoginToken)throw new Error("No getAuthTokensFromLoginToken result");await Y();if(new URLSearchParams(window.location.search).get("action")==="create-new-workspace"){await c.query({query:CBe}),d(Ph.WorkspaceCreation)}}catch(Ee){';
if (!source.includes(workspaceLoginTo)) {
  if (!source.includes(workspaceLoginFrom)) throw new Error('Twenty workspace-creation login transition not found');
  source = source.replace(workspaceLoginFrom, workspaceLoginTo);
}

// Workspace URLs intentionally share one hostname in this deployment. Apollo's
// record cache is not keyed by workspace, so a soft /verify transition can show
// the selected workspace name while retaining the previous workspace's records.
// Rotate the server-owned HttpOnly session through the dedicated endpoint and
// replace the document. The reload is the tenant-cache boundary: no record,
// metadata, view, or navigation state from the previous workspace survives it.
const workspaceSwitchFrom = 'k=async T=>{a(wg(T.workspaceUrls))}';
const workspaceSwitchPrior = 'k=async T=>{const{pathname:R,searchParams:W}=Het(T);await a(wg(T.workspaceUrls),R,W)}';
const workspaceSwitchVerify = 'k=async T=>{const{pathname:R,searchParams:W}=Het(T);window.location.assign(l(wg(T.workspaceUrls),R,W))}';
const workspaceSwitchRedirect = 'k=async T=>{const{searchParams:W}=Het(T);window.location.assign("/api/auth/switch-workspace?loginToken="+encodeURIComponent(W.loginToken))}';
const workspaceSwitchNoop = 'k=async T=>{}';
const workspaceSwitchTo = workspaceSwitchRedirect;
if (!source.includes(workspaceSwitchTo)) {
  if (source.includes(workspaceSwitchNoop)) source = source.replace(workspaceSwitchNoop, workspaceSwitchTo);
  else if (source.includes(workspaceSwitchVerify)) source = source.replace(workspaceSwitchVerify, workspaceSwitchTo);
  else if (source.includes(workspaceSwitchPrior)) source = source.replace(workspaceSwitchPrior, workspaceSwitchTo);
  else {
    if (!source.includes(workspaceSwitchFrom)) throw new Error('Twenty same-origin workspace switch handler not found');
    source = source.replace(workspaceSwitchFrom, workspaceSwitchTo);
  }
}

// Keep the anchor itself functional for keyboard activation, open-in-new-tab,
// and any browser path where the delegated React click handler does not run.
// Both activation paths must cross the same server-side session boundary.
const workspaceLinkFrom = 'to:l(wg(T.workspaceUrls)),onClick:R=>{R?.preventDefault(),k(T)}';
const workspaceLinkVerify = 'to:l(wg(T.workspaceUrls),Het(T).pathname,Het(T).searchParams),onClick:R=>{R?.preventDefault(),k(T)}';
const workspaceLinkRedirect = 'to:"/api/auth/switch-workspace?loginToken="+encodeURIComponent(Het(T).searchParams.loginToken),onClick:R=>{R?.preventDefault(),k(T)}';
const workspaceLinkSoft = 'to:l(wg(T.workspaceUrls),Het(T).pathname,Het(T).searchParams)';
const workspaceLinkTo = workspaceLinkRedirect;
if (!source.includes(workspaceLinkTo)) {
  if (source.includes(workspaceLinkSoft)) source = source.replace(workspaceLinkSoft, workspaceLinkTo);
  else if (source.includes(workspaceLinkVerify)) source = source.replace(workspaceLinkVerify, workspaceLinkTo);
  else {
    if (!source.includes(workspaceLinkFrom)) throw new Error('Twenty same-origin workspace anchor not found');
    source = source.replace(workspaceLinkFrom, workspaceLinkTo);
  }
}

await writeFile(path, source);

// After creating a same-origin workspace, exchange the new workspace token and
// then perform a document navigation into the CRM. The upstream multi-domain
// redirect is skipped on one hostname; returning success without a navigation
// leaves isCreatingWorkspaceState=true and the creation form appears hung.
const signInPath = new URL('../frontend/assets/SignInUp-CinvB_D3-v3.js', import.meta.url);
let signInSource = await readFile(signInPath, 'utf8');
const postCreateFrom = 'return o?(await s(ue(m.signUpInNewWorkspace.workspace.workspaceUrls),B.Verify,{loginToken:g},"_self"),!0):(await t(g),!0)';
const postCreatePrior = 'return o?(await s(ue(m.signUpInNewWorkspace.workspace.workspaceUrls),B.Verify,{loginToken:g},"_self"),!0):(window.history.replaceState(null,"","/objects/people"),await t(g),!0)';
const postCreateTo = 'return o?(await s(ue(m.signUpInNewWorkspace.workspace.workspaceUrls),B.Verify,{loginToken:g},"_self"),!0):(await t(g),window.location.assign("/objects/people"),!0)';
if (!signInSource.includes(postCreateTo)) {
  if (signInSource.includes(postCreatePrior)) signInSource = signInSource.replace(postCreatePrior, postCreateTo);
  else {
    if (!signInSource.includes(postCreateFrom)) throw new Error('Twenty post-create workspace transition not found');
    signInSource = signInSource.replace(postCreateFrom, postCreateTo);
  }
}
await writeFile(signInPath, signInSource);

// The upstream member table deliberately disables navigation for the current
// member. In a single-owner workspace that makes the only row inert and blocks
// the owner from opening the member detail/role surface. Profile settings stay
// available separately; the administrative members table must consistently
// navigate for every active member, including the current owner.
const membersPath = new URL('../frontend/assets/SettingsWorkspaceMembers-QsW--6Cp.js', import.meta.url);
let membersSource = await readFile(membersPath, 'utf8');
const memberClickFrom = 'onClick:()=>{S?.id!==a.id&&o(T.WorkspaceMemberPage,{workspaceMemberId:a.id})}';
const memberClickTo = 'onClick:()=>{o(T.WorkspaceMemberPage,{workspaceMemberId:a.id})}';
if (!membersSource.includes(memberClickTo)) {
  if (!membersSource.includes(memberClickFrom)) throw new Error('Twenty workspace member row handler not found');
  membersSource = membersSource.replace(memberClickFrom, memberClickTo);
}
const memberChevronFrom = 'children:S?.id!==a.id&&(0,e.jsx)(me,{size:t.icon.size.sm})';
const memberChevronTo = 'children:(0,e.jsx)(me,{size:t.icon.size.sm})';
if (!membersSource.includes(memberChevronTo)) {
  if (!membersSource.includes(memberChevronFrom)) throw new Error('Twenty workspace member row chevron not found');
  membersSource = membersSource.replace(memberChevronFrom, memberChevronTo);
}
await writeFile(membersPath, membersSource);
