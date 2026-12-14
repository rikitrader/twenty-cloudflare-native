import { readFile, writeFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

// People are added in the project hub, not by CRM email invitation (the hub owns identity; a CRM
// invite would create an account the hub never authorized). Settings › Members › Invite therefore
// shows one "Add people in Hub" button that opens /_hub/people (302 to the hub's user admin) in a
// new tab. The section only renders for WORKSPACE_MEMBERS holders (owner/admin), and the pending
// invitation list below it keeps working so legacy invitations can still be revoked. Resend (no
// invitation mail provider) and Approved Domains (domain sign-up would bypass the hub) are removed.
// Deterministic and idempotent, like the other patch-twenty-* scripts.
export const CHUNK = '../frontend/assets/SettingsWorkspaceMembers-QsW--6Cp.js';

export const INVITE_HEADER = '(0,e.jsx)(L,{title:s._({id:"0M8+El"}),description:s._({id:"mjK8F3"})})';
export const HUB_HEADER = '(0,e.jsx)(L,{title:"Add people",description:"People are added and removed in the Hub, which only Hub Owners can open. The first change asks for a fresh 2FA code. Their Hub level sets their CRM access."})';

export const INVITE_FORM_START = '(0,e.jsx)("form",{onSubmit:M,children:(0,e.jsxs)(et,{children:[(0,e.jsx)(st,{children:(0,e.jsx)(oe,{name:"emails"';
export const INVITE_FORM_END = 'disabled:_||!!c.emails})]})})},nt=Fe()';
export const HUB_BUTTON = '(0,e.jsx)(et,{children:(0,e.jsx)(F,{Icon:gs,variant:"primary",accent:"blue",title:"Add people in Hub",onClick:()=>{window.open("/_hub/people","_blank","noopener,noreferrer")}})})/* cloudflare-native: hub invite */},nt=Fe()';

export const RESEND_BUTTON = '(0,e.jsx)(te,{onClick:()=>{M(c.id)},variant:"tertiary",size:"medium",Icon:ws}),';
export const APPROVED_DOMAINS = ',(0,e.jsxs)(b,{children:[(0,e.jsx)(L,{title:s._({id:"9tggYj"}),description:s._({id:"xJR+Wq"})}),(0,e.jsx)(Os,{})]})';

const once = (source, needle, label) => {
  const count = source.split(needle).length - 1;
  if (count !== 1) throw new Error(`Expected one ${label}, found ${count}`);
};

export function hubInvite(source) {
  if (source.includes(HUB_BUTTON)) return source;
  once(source, INVITE_HEADER, 'invite section header');
  once(source, INVITE_FORM_START, 'invite form start');
  once(source, INVITE_FORM_END, 'invite form end');
  once(source, RESEND_BUTTON, 'invitation resend button');
  once(source, APPROVED_DOMAINS, 'approved domains section');
  const start = source.indexOf(INVITE_FORM_START);
  const end = source.indexOf(INVITE_FORM_END) + INVITE_FORM_END.length;
  if (end <= start) throw new Error('Invite form markers are out of order');
  return (source.slice(0, start) + HUB_BUTTON + source.slice(end))
    .replace(INVITE_HEADER, HUB_HEADER).replace(RESEND_BUTTON, '').replace(APPROVED_DOMAINS, '');
}

if (isMain(import.meta.url)) {
  const path = new URL(CHUNK, import.meta.url);
  const source = await readFile(path, 'utf8');
  const patched = hubInvite(source);
  if (patched !== source) await writeFile(path, patched);
}
