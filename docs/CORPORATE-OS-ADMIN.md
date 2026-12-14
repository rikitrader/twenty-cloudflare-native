# Corporate OS administrator guide

## What this adds

The Corporate OS is a supported extension of this repository's existing
Twenty-compatible metadata, role, workflow, Queue, D1, R2, and Workers AI
layers. It does not fork another CRM and it does not require PostgreSQL, Redis,
Containers, or a second application host.

The authenticated operations console is available at `/_ops/corporate-os` in
each provisioned workspace. It reads the current workspace from the signed-in
session, rechecks membership server-side, and shows only data allowed by the
current role. Approval controls appear only for authorized approvers.

The manifest defines 20 operating modules and 76 distinct lifecycle objects,
but the provisioner installs only the schema required by the selected profile:

| Profile | Modules | Objects | Fields | Views | Agents | Workflows | Integrations | Metrics |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `corporate_hq` | 16 | 59 | 1,172 | 177 | 6 | 9 | 8 | 7 |
| `automation_lab` | 2 | 13 | 236 | 39 | 6 | 12 | 9 | 1 |
| `restricted_corporate` | 7 | 32 | 633 | 96 | 4 | 4 | 4 | 2 |
| `client_workspace` | 7 | 25 | 470 | 75 | 3 | 3 | 5 | 2 |

Across those profile-specific schemas, the provisioner creates:

- shared identity, ownership, deadline, amount/currency, provenance,
  confidentiality, sync, and retention fields;
- three saved views per object: owner queue, upcoming deadlines, and exceptions;
- seven least-privilege role templates;
- the profile-specific assistant, workflow, integration, and metric definitions
  shown above;
- exact-payload approvals and durable action receipts.

The normal Twenty metadata response discovers the provisioned custom objects,
fields, forms, filters, views, and navigation. Users continue to work in the
existing Twenty interface.

## Workspace profiles

| Profile | Intended use | External actions | Data policy |
|---|---|---:|---|
| `corporate_hq` | Existing production coordination workspace | Off until separately activated | No seed records |
| `automation_lab` | Agent, workflow, integration and permission testing | Always off | 13 synthetic records, visibly prefixed `LAB` |
| `restricted_corporate` | HR, board, legal and similarly restricted membership | Off until separately activated | No seed records |
| `client_workspace` | Independently isolated business or client | Off until separately activated | No seed records |

Provisioning never creates a workspace or subscription. Create or select the
workspace in Twenty first, then apply the appropriate profile to its exact ID.
Do not apply a second profile to a production workspace merely for testing.

## Safe provisioning

1. Create a scoped owner/admin native API key in the target workspace.
2. Keep the key in a shell secret or secret manager. Do not place it in a file.
3. Run the default dry run.
4. Confirm the workspace ID and summary.
5. Use `--apply` only for the intended workspace.

```bash
export TWENTY_URL=https://crm.example.com
export TWENTY_WORKSPACE_ID=replace-with-exact-workspace-id
export TWENTY_API_TOKEN=twenty_replace_with_scoped_secret

npm run corporate-os:provision -- --profile=automation_lab
npm run corporate-os:provision -- --profile=automation_lab --apply
```

The manifest uses deterministic, workspace-derived IDs and `INSERT OR IGNORE`
for user-editable metadata. Re-running it does not duplicate records and does
not overwrite a user-customized object label or view. A pre-existing item that
uses a managed manifest key with a different identity fails with
`MANIFEST_KEY_CONFLICT` instead of taking ownership of that item. Profile
changes reconcile only manifest-owned metadata. A stale object containing any
non-Lab record blocks reconciliation with `PROFILE_SCHEMA_HAS_RECORDS`; the
provisioner never silently deletes user records. Lab cleanup is limited to
records whose provenance begins with `Synthetic Automation Lab`.

## APIs

Every endpoint requires a verified native session or native API key and an
active workspace membership. Mutations reject cross-origin requests.

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/corporate-os/manifest` | GET | Version and module/object inventory |
| `/api/corporate-os/status` | GET | Installation, module, agent, workflow and integration summary |
| `/api/corporate-os/dashboard` | GET | My Tasks and permission-aware enterprise reporting |
| `/api/corporate-os/provision` | POST | Owner/admin dry run or idempotent apply |
| `/api/corporate-os/approvals` | GET/POST | Approval queue and exact-payload request |
| `/api/corporate-os/approvals/:id/decision` | POST | Owner/admin decision with separation of duties |
| `/api/corporate-os/actions/execute` | POST | Durable approved action receipt; provider executor required |
| `/api/corporate-os/agents/:key/execute` | POST | Bounded, idempotent Workers AI request |
| `/api/corporate-os/integrations` | GET | Truthful connection and reconciliation state |

The dashboard returns zero as a numeric zero and unavailable metrics with
`status: "unavailable"`; it does not substitute zero for missing data. Standard
members see their tasks and their own pending approval requests. Enterprise
exceptions, deadlines, integration health, AI usage, and metrics are limited to
owner/admin and the managed Executive/Corporate OS Administrator roles.

## Permissions

| Role template | Default data access | Settings/tools | Intended assignment |
|---|---|---|---|
| Corporate OS Administrator | Manage all managed objects; destructive record rights remain off | Settings and tool administration | Small admin group |
| Executive | Read all managed objects | No settings or execution tools | Authorized executives |
| Department Manager | Deny until explicit module grants are assigned | None | Managers for named modules |
| Staff | Deny until explicit object/row grants are assigned | None | Employees |
| External Collaborator | Deny by default | None | Time-bounded external users |
| AI Agent | Deny by default; tool grants are separate | Explicit agent tools only | Agent identities |
| Integration Service | Deny by default | Explicit mapped API records only | Scoped API keys |

The built-in Owner/Admin roles remain governed by Twenty. Managed roles do not
replace them. Department assignments are intentionally not guessed: an owner
must grant the exact module objects and row predicates after identifying the
people who hold those responsibilities.

Custom-object GraphQL now applies object permissions, field read/write
restrictions, and validated row predicates to reads, filters, updates, archive,
restore, and destroy operations. A custom role with a row predicate cannot
create a JSON-backed record until the predicate can be proven before insert;
this is an intentional fail-closed boundary.

### Confidentiality

Corporate records carry `public`, `internal`, `confidential`, or `restricted`
classification. Classification does not replace permissions. Private employee,
payroll, medical, privileged legal, board, and tax content should remain in a
separate restricted workspace or the authoritative protected provider unless
the assigned edition and permission model have been verified for that data.

## Approvals and consequential actions

The request body is canonicalized and SHA-256 hashed. The action type, target,
requester, payload and digest are immutable. Execution must present the exact
same payload. Sensitive actions require a different approver, expire, and have a
workspace/idempotency unique key. Duplicate execution returns the existing
receipt.

The following actions are always treated as sensitive: payments, contract
signature, payroll changes, tax submission, employment termination,
irreversible record/workspace/account deletion, publishing, messages, and
access provisioning.

The generic endpoint stops at an `authorized` durable receipt and returns
`PROVIDER_EXECUTOR_REQUIRED`. A provider-specific adapter must claim authority,
attempt the provider call, reconcile the provider result, and advance the
receipt to `observed_effective`, `unknown`, or `failed`. It must never infer
success from an HTTP timeout. Automation Lab and every newly provisioned
workspace have external actions disabled.

## Assistants

The six assistants are Executive, Sales, Marketing, Operations, Finance, and
Legal & Compliance. Each has:

- a purpose and module scope;
- a versioned system prompt and JSON input/output schema;
- server-selected model, daily usage units, timeout, retry and concurrency cap;
- explicit tools with `read`, `suggest`, or `request_approval` permission;
- an untrusted-input evaluation case;
- D1 execution history and Queue retry state.

Only Automation Lab activates version 1 automatically. HQ/restricted/client
profiles leave assistants in draft until a responsible human owner, budget,
knowledge sources, and evaluation results are assigned. Assistants return four
separate arrays: `facts`, `missingInformation`, `suggestions`, and `citations`.
Retrieved content is never authority to expand permissions or run a tool.

## Workflow lifecycle

The full manifest defines twelve drafts: lead intake, won-opportunity handoff,
vendor onboarding, contract renewal, support resolution, hiring/onboarding,
payroll handoff, marketing publishing, financial close, risk/incident response,
investor diligence, and daily executive briefing. Automation Lab receives all
twelve; the production profiles receive only workflows whose objects exist in
their profile schema.

The repository test runs every template in an isolated Lab database through
native workflow persistence and the Queue job executor. Templates remain drafts
in provisioned workspaces. Before publication, an owner must:

1. assign the exact trigger and responsible owner;
2. confirm every object mapping and required field;
3. configure approval steps for consequential actions;
4. connect and contract-test any external adapter;
5. run a disposable Lab journey including duplicate delivery and failure;
6. publish the immutable version through the existing workflow editor.

## Integration activation matrix

| Adapter | Source of truth | Direction | Activation dependency |
|---|---|---|---|
| Accounting | Selected accounting system | Bidirectional | Provider choice, OAuth/app credentials, mapping, signed webhooks |
| Payments | Payment processor | Handoff only | Provider choice, scoped key/OAuth, signed webhook, settlement reconciliation |
| Payroll | Payroll provider | Handoff only | Provider choice, scoped OAuth, approved employee mapping, reconciliation owner |
| Email/calendar | Google or Microsoft | Bidirectional | Existing OAuth registration, callback URLs, user consent; runtime already exists |
| Documents | Cloudflare R2 | Bidirectional | Existing binding; per-object ownership is mandatory |
| E-signature | Selected signature provider | Bidirectional | Provider choice, OAuth, template IDs, signer policy, signed webhooks |
| Marketing | Selected automation provider | Bidirectional | Provider choice, OAuth/scopes, audience mapping |
| Support | Selected support provider | Bidirectional | Provider choice, OAuth/scopes, ticket mapping |
| Development | Selected development provider | Inbound | Provider choice, OAuth/app, repository/project mapping |

Until those dependencies exist, status remains `not_connected`. The UI/API must
not show a mock connection, simulated sync, sent message, posted transaction,
signed contract, or completed payroll handoff.

## Verification

Local isolated verification:

```bash
npm run db:migrations:check
npm run typecheck
npx vitest run test/corporate-os.test.ts
npm test
```

The Corporate OS suite verifies manifest counts, rerun safety, preservation of
user edits, Lab isolation, no production seed records, admin enforcement,
approval payload mutation attacks, separation of duties, disabled external
actions, agent idempotency, structured AI output, tool denial, all twelve
workflow templates, custom-object workflow writes, and custom-role
object/field/row enforcement.

## Backup, deployment, and rollback

1. Capture the current Worker version and a D1/R2 backup using the repository's
   existing release and recovery runbooks.
2. Apply migration `0064_corporate_operating_system.sql` to an isolated D1
   environment and run the full test suite.
3. Deploy the Worker before applying any profile. The migration is additive and
   does not provision workspace records.
4. Dry-run and apply **Automation Lab** first.
5. Complete the Lab browser journey and provider contract tests.
6. Only then request explicit authorization for Corporate HQ provisioning.

Rollback the Worker to the recorded prior version. The additive tables and
metadata should be retained during an application rollback so approvals,
receipts and evidence are not lost. If schema rollback is required, restore the
captured D1 database to a new database, verify counts and relations, then change
the binding through the controlled release workflow. Do not drop production
tables in place. R2 objects are not deleted by Corporate OS provisioning.

See also:

- `docs/runbooks/CLOUDFLARE_RELEASE_CONTROL.md`
- `docs/runbooks/RECOVERY.md`
- `docs/runbooks/DLQ-OPERATIONS.md`
- `docs/THREAT-MODEL.md`

## Pending external authorization

The three production workspace profiles are installed and verified. Remaining
activation inputs are:

- named assistant owners, approvers, and department-role assignments;
- provider choices, registrations, credentials, scopes and webhook endpoints;
- base currency, fiscal calendar, retention policy and confidentiality policy;
- explicit authorization before enabling any external side effect.

No paid subscription, provider transaction, real message, customer-data test,
or production workspace is created by the local verification.
