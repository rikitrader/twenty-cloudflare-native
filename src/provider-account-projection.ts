import type { Env } from './types';

/** The address this CRM sends from, in the shape the email composer looks for. The composer only opens for an account
 * that can send. Connected Google and Microsoft accounts cannot: their imports are read-only, and SendEmail refuses
 * any other sender. They keep their provider in capitals, which the composer does not accept as a sender. */
export function crmSender(env: Env, workspaceId: string) {
  if (!env.CRM_EMAIL || !env.CRM_EMAIL_FROM) return [];
  return [{ __typename: 'ConnectedAccount', id: `crm-sender:${workspaceId}`, provider: 'imap_smtp_caldav', name: 'CRM email', handle: env.CRM_EMAIL_FROM,
    scopes: [], handleAliases: [], createdAt: null, updatedAt: null, lastCredentialsRefreshedAt: null, authFailedAt: null, authFailedReason: null,
    archivedAt: null, lastSignedInAt: null, userWorkspaceId: null, connectionProviderId: null, visibility: null,
    connectionParameters: { IMAP: null, CALDAV: null, SMTP: { host: 'Cloudflare Email Service', port: 465, connectionSecurity: 'SSL_TLS', username: env.CRM_EMAIL_FROM } } }];
}

/** Personal projection: administrators also see only accounts they personally connected.
 * Administration of the whole workspace belongs to the separate admin-only REST page.
 */
export async function myProviderAccounts(env: Env, workspaceId: string, subject: string) {
  const rows = await env.CRM_DB!.prepare(`SELECT a.id,a.account_type AS provider,a.name,a.created_at AS createdAt,a.updated_at AS updatedAt,
      i.provider_handle AS handle,c.scopes_json AS scopes,c.updated_at AS credentialsUpdatedAt
    FROM integration_accounts a JOIN integration_account_owners o ON o.account_id=a.id AND o.workspace_id=a.workspace_id
    LEFT JOIN integration_provider_identities i ON i.account_id=a.id AND i.workspace_id=a.workspace_id
    JOIN integration_credentials c ON c.account_id=a.id AND c.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND o.identity_subject=? AND a.status='connected' AND a.account_type IN ('google','microsoft')
    ORDER BY a.updated_at DESC LIMIT 200`).bind(workspaceId, subject).all<Record<string,unknown>>();
  return rows.results.map(row => {
    let scopes: string[] = [];
    try { const value = JSON.parse(String(row.scopes ?? '[]')); if (Array.isArray(value)) scopes = value.filter((scope): scope is string => typeof scope === 'string'); } catch { /* Unknown grants stay unknown. */ }
    return { __typename: 'ConnectedAccount', id: row.id, provider: String(row.provider).toUpperCase(), name: row.name,
      handle: row.handle ?? null, scopes, handleAliases: [], createdAt: row.createdAt, updatedAt: row.updatedAt,
      lastCredentialsRefreshedAt: row.credentialsUpdatedAt ?? null,
      authFailedAt: null, authFailedReason: null, archivedAt: null, lastSignedInAt: null,
      userWorkspaceId: null, connectionProviderId: null, visibility: null, connectionParameters: null };
  });
}
