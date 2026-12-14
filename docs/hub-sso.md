# Project hub SSO

Each CRM deployment trusts only its own project hub (repo `example/project-hub`):

| Config | Hub service | Hub sign-in | Workspace |
|---|---|---|---|
| `wrangler.acme.jsonc` | `acme-hub` | https://hub.acme.example | Acme Inc. `b633df69…` |
| `wrangler.globex.jsonc` | `globex-hub` | https://hub.globex.example | Globex Business OS `c84365d1…` |
| `wrangler.jsonc` (Initech) | `initech-hub` | https://hub.initech.example | 01 — Corporate HQ `75c22091…` |

## Flow

1. The hub launcher's CRM tile goes to `/go/crm`, which re-checks access and redirects to `<crm>/api/auth/hub`.
2. The CRM passes the browser's `Cookie` header to `env.HUB.verify(cookie, "crm")` over the service binding.
   No signing secret is shared; a session from another project's hub is unknown to this hub and refused.
3. If allowed, the CRM finds the CRM user bound to that hub user id (`hub_identities`, keyed by
   `HUB_PROJECT` + hub user id), never by email, or creates a fresh one. It ensures membership in
   `HUB_WORKSPACE_ID` (see Roles below), opens a native session linked to the hub session
   (`hub_session_links`), and hands off through `/verify?loginToken=hub_…`. That is a single-use,
   2-minute code, so the session id never appears in a URL.
4. Every later request re-checks the link. Once the hub session is revoked or expired
   (logout, sign-out-everywhere, user disabled), the CRM session is revoked within 15 seconds,
   and an open `/metadata` realtime stream closes on its next poll.

## Roles

The hub level sets the ceiling: Owner → owner, Manager → admin, Staff/Limited → member.
- A new member gets the ceiling role.
- On later sign-ins an existing CRM role is lowered to the ceiling if it is above it, and never raised.
  A hub promotion therefore doesn't promote anyone in the CRM; a CRM owner or admin does that.
- A member deactivated in the CRM stays deactivated. Hub sign-in refuses them and doesn't reactivate.

## Hub outages

A failed hub liveness call is retried once. If the hub still can't answer, that request is refused,
but the CRM session is **not** revoked: users get back in as soon as the hub recovers. Only a definite
"session not active" answer from the hub revokes the CRM session.

## The gate: `HUB_REQUIRED`

- `"false"` (default): hub SSO works, and direct CRM password sign-in still works so nobody is locked out.
- `"true"`: `/welcome` redirects to the hub, `SignIn` / `GetLoginTokenFromCredentials` return 403,
  and native sessions without a hub link are refused. Agent API keys (`Bearer twenty_…`) are unaffected.

To flip a deployment, after verifying SSO end to end on it:

```bash
# edit the deployment's config: "HUB_REQUIRED": "true"
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
npm run patch:twenty && ~/.claude/scripts/ship-deploy.sh "$PWD" -- npx wrangler deploy -c wrangler.acme.jsonc
```

To roll back, set it to `"false"` and redeploy. Hub users keep working either way.
