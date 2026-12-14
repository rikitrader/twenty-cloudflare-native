import { crmMetadata } from './crm-metadata';
import type { Env } from './types';
import { brandFor, brandLogoUrl, memberLocale } from './branding';
import type { AccessIdentity } from './access';
import { compatibilityId } from './compatibility-id';
import { crmPermissions } from './crm-records';
import { createNativeSession, nativeSessionToken } from './native-auth';
import { inheritHubLink } from './hub-sso';
import { twoFactorSummary } from './native-two-factor';
import { activeWorkspaceMembers } from './workspace-members';

/** Called only after the server's workspace-membership authorization check. */
export async function currentUserResponse(request: Request, env: Env, actor: AccessIdentity, workspaceId: string): Promise<Response> {
  const db = env.CRM_DB!;
  const [profile, storedMemberSettings, storedWorkspaceSettings, memberships, count] = await Promise.all([
    // Profile pictures are valid even when a native signup has not created an
    // optional voter_profiles row yet. Anchor each value independently so an
    // uploaded avatar survives a reload for every account type.
    db.prepare(`SELECT
      (SELECT display_name FROM voter_profiles WHERE workspace_id = ? AND identity_subject = ? LIMIT 1) AS displayName,
      (SELECT locale FROM voter_profiles WHERE workspace_id = ? AND identity_subject = ? LIMIT 1) AS locale,
      (SELECT avatar_url FROM workspace_member_pictures WHERE workspace_id = ? AND identity_subject = ? LIMIT 1) AS avatarUrl`)
      .bind(workspaceId, actor.subject, workspaceId, actor.subject, workspaceId, actor.subject)
      .first<{displayName:string|null;locale:string|null;avatarUrl:string|null}>(),
    db.prepare('SELECT value_json as value FROM workspace_settings WHERE workspace_id=? AND setting_key=?')
      .bind(workspaceId, `memberSettings:${actor.subject}`).first<{value:string}>(),
    db.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id=? AND setting_key='workspaceProfile'")
      .bind(workspaceId).first<{value:string}>(),
    db.prepare("SELECT w.id, w.name, wl.logo_url as logoUrl, COALESCE(wl.activation_status,'ACTIVE') as activationStatus, COALESCE('custom:' || ra.role_id,m.role) AS role, ra.role_id as roleId, cr.label as roleLabel, m.created_at as createdAt FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id LEFT JOIN workspace_lifecycle wl ON wl.workspace_id=w.id LEFT JOIN role_assignments ra ON ra.workspace_id=m.workspace_id AND ra.identity_subject=m.identity_subject LEFT JOIN custom_roles cr ON cr.workspace_id=m.workspace_id AND cr.id=ra.role_id WHERE m.identity_subject = ? AND m.status = 'active' AND COALESCE(wl.activation_status,'ACTIVE')!='DELETING' ORDER BY m.created_at")
      .bind(actor.subject).all<{id:string;name:string;logoUrl:string|null;activationStatus:string;role:string;roleId:string|null;roleLabel:string|null;createdAt:string}>(),
    db.prepare("SELECT COUNT(*) as count FROM workspace_members WHERE workspace_id = ? AND status = 'active'")
      .bind(workspaceId).first<{count:number}>(),
  ]);
  let memberSettings: Record<string, unknown> = {};
  try { memberSettings = storedMemberSettings ? JSON.parse(storedMemberSettings.value) as Record<string, unknown> : {}; } catch { memberSettings = {}; }
  const storedName = memberSettings.name && typeof memberSettings.name === 'object' ? memberSettings.name as Record<string, unknown> : {};
  let workspaceSettings: Record<string, unknown> = {};
  try { workspaceSettings = storedWorkspaceSettings ? JSON.parse(storedWorkspaceSettings.value) as Record<string, unknown> : {}; } catch { workspaceSettings = {}; }
  const workspace = memberships.results.find(w=>w.id===workspaceId);
  if(!workspace) return Response.json({errors:[{message:'forbidden'}]},{status:403});
  const origin = new URL(request.url).origin;
  const workspaceUrls = {__typename:'WorkspaceUrls',subdomainUrl:origin,customUrl:null};
  const displayName = profile?.displayName || (actor.email ?? '').split('@')[0];
  const firstName = typeof storedName.firstName === 'string' ? storedName.firstName : displayName;
  const lastName = typeof storedName.lastName === 'string' ? storedName.lastName : '';
  const name = {__typename:'FullName',firstName,lastName};
  const locale = memberLocale(env, memberSettings.locale, profile?.locale);
  const memberId = await compatibilityId(`member:${workspaceId}:${actor.subject}`);
  const userId = actor.subject.startsWith('user:') ? actor.subject.slice(5) : await compatibilityId(`user:${actor.subject}`);
  const workspaceMember = {
    __typename:'WorkspaceMember',id:memberId,userId,
    workspaceId,userWorkspaceId:memberId,userEmail:actor.email ?? '',
    name,role:workspace.role,status:'active',locale,createdAt:workspace.createdAt,
    roles:[workspace.roleId?{__typename:'Role',id:workspace.roleId,label:workspace.roleLabel??'Custom role',isEditable:true}: {__typename:'Role',id:workspace.role,label:workspace.role[0].toUpperCase()+workspace.role.slice(1),isEditable:false}],
    avatarUrl:profile?.avatarUrl ?? null,colorScheme:memberSettings.colorScheme ?? 'System',uiScale:memberSettings.uiScale ?? 'STANDARD',openRecordIn:memberSettings.openRecordIn ?? 'SIDE_PANEL',
    timeZone:memberSettings.timeZone ?? 'system',dateFormat:memberSettings.dateFormat ?? 'SYSTEM',timeFormat:memberSettings.timeFormat ?? 'SYSTEM',numberFormat:memberSettings.numberFormat ?? 'SYSTEM',calendarStartDay:memberSettings.calendarStartDay ?? 1,
  };
  const currentWorkspace = {
    __typename:'Workspace',id:workspaceId,displayName:workspace.name,name:workspace.name,
    activationStatus:workspace.activationStatus,isPasswordAuthEnabled:workspaceSettings.isPasswordAuthEnabled !== false,isPublicInviteLinkEnabled:workspaceSettings.isPublicInviteLinkEnabled === true,
    workspaceUrls,installedApplications:[],featureFlags:[],workspaceMembersCount:count?.count ?? 0,
    defaultRole:null,currentBillingSubscription:null,billingCustomer:null,billingSubscriptions:[],billingEntitlements:[],
    logo:workspace.logoUrl ?? brandLogoUrl(brandFor(env), new URL(request.url).origin),inviteHash:null,allowImpersonation:workspaceSettings.allowImpersonation === true,workspaceDiscoverability:workspaceSettings.workspaceDiscoverability ?? 'NOT_DISCOVERABLE',
    isGoogleAuthEnabled:workspaceSettings.isGoogleAuthEnabled === true,isMicrosoftAuthEnabled:workspaceSettings.isMicrosoftAuthEnabled === true,isGoogleAuthBypassEnabled:false,
    isMicrosoftAuthBypassEnabled:false,isPasswordAuthBypassEnabled:false,
    subdomain:new URL(request.url).hostname.split('.')[0],customDomain:null,isCustomDomainEnabled:false,
    hasValidSignedEnterpriseKey:false,hasValidEnterpriseValidityToken:false,workspaceCustomApplication:null,
    aiChatModelTier:null,aiAgentModelTier:null,isAutoModelSelectionEnabled:false,aiModelIdByTier:{},
    aiAdditionalInstructions:null,isTwoFactorAuthenticationEnforced:workspaceSettings.isTwoFactorAuthenticationEnforced === true,
    trashRetentionDays:30,eventLogRetentionDays:30,
    editableProfileFields:['firstName','lastName','profilePicture'],
    isInternalMessagesImportEnabled:workspaceSettings.isInternalMessagesImportEnabled === true,
  };
  // Explicit GraphQL typenames are required for Apollo to retain fragment data.
  // Every listed workspace comes from this authenticated identity's membership.
  const activeSessions = actor.subject.startsWith('user:')
    ? await db.prepare('SELECT id,workspace_id as workspaceId FROM native_sessions WHERE identity_subject=? AND revoked_at IS NULL AND expires_at>? ORDER BY last_seen_at DESC')
      .bind(actor.subject, new Date().toISOString()).all<{id:string;workspaceId:string}>()
    : { results: [] as {id:string;workspaceId:string}[] };
  const sessionByWorkspace = new Map<string,string>();
  for (const session of activeSessions.results) if (!sessionByWorkspace.has(session.workspaceId)) sessionByWorkspace.set(session.workspaceId, session.id);
  const availableWorkspacesForSignIn = await Promise.all(memberships.results.map(async w=>{
    let loginToken:null|string = null;
    if(actor.subject.startsWith('user:')) {
      loginToken = sessionByWorkspace.get(w.id) ?? null;
      if (!loginToken) { loginToken = (await createNativeSession(env,userId,w.id)).id; await inheritHubLink(env, nativeSessionToken(request), loginToken); }
    }
    return {
      __typename:'AvailableWorkspace',id:w.id,displayName:w.name,workspaceUrls,
      loginToken,inviteHash:null,personalInviteToken:null,logo:w.logoUrl ?? brandLogoUrl(brandFor(env), new URL(request.url).origin),sso:[],
    };
  }));
  const availableWorkspaces = {
    __typename:'AvailableWorkspaces',
    availableWorkspacesForSignIn,availableWorkspacesForSignUp:[],
  };
  // One entry per object the UI can open, keyed by the id the metadata API exposes, so the
  // frontend offers New / edit / delete exactly where the backend allows them.
  const readOnlyObjects = new Set(['workspaceMember','workflowVersion','workflowRun']);
  const adminOnlyObjects = new Set(['workflow']); // workflow writes are owner/admin-gated server-side
  const builtInPermissions = workspace.role.startsWith('custom:') ? null : await crmPermissions(env,workspaceId,workspace.role);
  const isAdmin = workspace.role === 'owner' || workspace.role === 'admin';
  const metadataObjects = (await crmMetadata(env,workspaceId)).filter(object=>!object.isSystem||readOnlyObjects.has(object.nameSingular));
  const objectsPermissions = await Promise.all(metadataObjects.map(async object=>{
    const name = object.nameSingular as string;
    const permissions=builtInPermissions ?? await crmPermissions(env,workspaceId,workspace.role,name);
    const writable = !readOnlyObjects.has(name) && (!adminOnlyObjects.has(name) || isAdmin);
    return {__typename:'ObjectPermission',objectMetadataId:object.id,
      canReadObjectRecords:name==='workspaceMember'||permissions.read,
      canCreateObjectRecords:writable&&permissions.create,
      canUpdateObjectRecords:writable&&permissions.update,
      canSoftDeleteObjectRecords:writable&&permissions.delete,canDestroyObjectRecords:writable&&permissions.delete,
      restrictedFields:{},rowLevelPermissionPredicates:[],rowLevelPermissionPredicateGroups:[]};
  }));
  const authenticationMethods = await twoFactorSummary(env, actor.subject);
  // The app picks people from this list, for example on a role's "Assign to member".
  const workspaceMembers = [workspaceMember, ...(await activeWorkspaceMembers(env,workspaceId)).filter(member=>member.id!==memberId)];
  const user = {
    __typename:'User',id:userId,userId,firstName,lastName,
    email:actor.email ?? '',displayName,locale,hasPassword:actor.subject.startsWith('user:'),
    // A workspace owner is not a server-wide administrator or impersonator.
    canAccessFullAdminPanel:false,canImpersonate:false,
    onboardingStatus:'COMPLETED',previousOnboardingStatus:null,isWorkspaceCreator:workspace.role==='owner',
    supportUserHash:null,workspaceMember,workspaceMembers,deletedWorkspaceMembers:[],
    currentUserWorkspace:{__typename:'UserWorkspace',id:workspaceMember.userWorkspaceId,
      permissionFlags:['PROFILE_INFORMATION','VIEWS',...(['owner','admin'].includes(workspace.role)?[
        // Not granted, so their settings entries stay hidden: SECURITY (SSO / approved domains),
        // APPLICATIONS + MARKETPLACE_APPS and
        // AI_SETTINGS (agents) are Twenty Cloud surfaces this Worker doesn't run. AI chat stays.
        // LAYOUTS too: page-layout edit mode (fields/view widget upserts) isn't served, so
        // Settings › Layout stays hidden; record pages still render their default layouts.
        'WORKSPACE','DATA_MODEL','WORKSPACE_MEMBERS','ROLES','CONNECTED_ACCOUNTS',
        'API_KEYS_AND_WEBHOOKS','AI','WORKFLOWS','IMPORT_CSV','EXPORT_CSV','UPLOAD_FILE','DOWNLOAD_FILE',
      ]:[])],
      isImpersonating:false,objectsPermissions,twoFactorAuthenticationMethodSummary:authenticationMethods},
    currentWorkspace,availableWorkspaces,userVars:{},
  };
  return Response.json({data:{currentUser:user,me:user}},{headers:{'cache-control':'no-store'}});
}
