/** Durable provider cursors. Each step is replayable until its checkpoint commits. */
export type Provider = 'google' | 'microsoft';
type Item = Record<string, any>;
type GoogleMail = { phase: 'baseline' | 'full' | 'history'; historyId?: string; pageToken?: string; pending?: Array<{ id: string; deleted: boolean }>; nextPageToken?: string; nextHistoryId?: string; pageLoaded?: boolean; fullStartedAt?: string; selection?: string; labelsLoaded?: boolean };
type MicrosoftMail = { discover: string[]; folders: Record<string, string>; order: string[]; index: number; pendingUrl?: string; discovering: boolean; fullStarted?: Record<string,string>; reconcileFolder?: string };
export type CalendarCursor = { url?: string; token?: string; start: string; end: string; full: boolean; startedAt: string; reconciling?: boolean };
export type SyncCheckpoint = { version: 1; provider: Provider; phase: 'calendar' | 'mail' | 'complete'; calendar: CalendarCursor; google?: GoogleMail; microsoft?: MicrosoftMail; lease?: { owner: string; until: number } };
export interface SyncIO {
  get(url: string): Promise<Response>;
  event(event: Item): Promise<void>;
  message(message: Item): Promise<void>;
  deleteMessage(id: string, folder?: string): Promise<void>;
  folder(folder: Item): Promise<void>;
  removeFolder(id: string): Promise<void>;
  reconcileCalendar(startedAt: string, start: string, end: string): Promise<boolean>;
  reconcileMail(startedAt: string, folder?: string): Promise<boolean>;
  selectedFolders(): Promise<string[]>;
  shouldReadMessage(message: Item): Promise<boolean>;
}
const GRAPH = 'https://graph.microsoft.com/v1.0/me';
const GMAIL = 'https://www.googleapis.com/gmail/v1/users/me';
const object = (v: unknown): Item => v && typeof v === 'object' && !Array.isArray(v) ? v as Item : {};
const list = (v: unknown): Item[] => Array.isArray(v) ? v.map(object) : [];
function calendar(now: number): CalendarCursor { return { start: new Date(now - 30 * 86400_000).toISOString(), end: new Date(now + 365 * 86400_000).toISOString(), full: true, startedAt: new Date(now).toISOString() }; }
export function readCheckpoint(raw: string | null, provider: Provider, now = Date.now()): SyncCheckpoint {
  if (raw?.startsWith('{')) {
    const saved = JSON.parse(raw) as SyncCheckpoint;
    if (saved.version !== 1 || saved.provider !== provider) throw new Error('invalid_provider_checkpoint');
    return saved;
  }
  return { version: 1, provider, phase: 'calendar', calendar: calendar(now), ...(provider === 'google' ? { google: raw ? { phase: 'history' as const, historyId: raw } : { phase: 'baseline' as const } } : { microsoft: { discover: [`${GRAPH}/mailFolders?$top=50&includeHiddenFolders=true`], folders: {}, order: [], index: 0, discovering: true } }) };
}
export function beginRound(state: SyncCheckpoint, now = Date.now()): void {
  if (state.phase !== 'complete') return;
  state.phase = 'calendar';
  state.calendar.startedAt = new Date(now).toISOString();
  // Refresh the finite calendar horizon monthly; old windows are never used to
  // delete events outside the explicitly fetched range.
  if (Date.parse(state.calendar.start) < now - 60 * 86400_000) state.calendar = calendar(now);
  if (state.google) state.google.labelsLoaded = false;
  if (state.microsoft) { state.microsoft.discover = [`${GRAPH}/mailFolders?$top=50&includeHiddenFolders=true`]; state.microsoft.order = []; state.microsoft.index = 0; state.microsoft.discovering = true; }
}
async function json(io: SyncIO, url: string, kind: string): Promise<Item> {
  const response = await io.get(url);
  if (!response.ok) throw new Error(`${kind}_http_${response.status}`);
  return object(await response.json());
}
async function calendarStep(state: SyncCheckpoint, io: SyncIO): Promise<void> {
  const c = state.calendar;
  if(c.reconciling){if(await io.reconcileCalendar(c.startedAt,c.start,c.end)){c.full=false;c.reconciling=false;state.phase='mail';}return;}
  let url = c.url;
  if (!url && state.provider === 'google') {
    const request = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    request.searchParams.set('singleEvents', 'true'); request.searchParams.set('maxResults', '25'); request.searchParams.set('showDeleted', 'true');
    if (c.token) request.searchParams.set('syncToken', c.token);
    else { request.searchParams.set('timeMin', c.start); request.searchParams.set('timeMax', c.end); }
    url = request.toString();
  }
  if (!url) url = `${GRAPH}/calendarView/delta?startDateTime=${encodeURIComponent(c.start)}&endDateTime=${encodeURIComponent(c.end)}`;
  const response = await io.get(url);
  if (response.status === 410) { state.calendar = { ...c, url: undefined, token: undefined, full: true, startedAt: new Date().toISOString() }; return; }
  if (!response.ok) throw new Error(`${state.provider}_calendar_http_${response.status}`);
  const body = object(await response.json());
  for (const event of list(state.provider === 'google' ? body.items : body.value)) await io.event(event);
  if (state.provider === 'google' && typeof body.nextPageToken === 'string') { const next = new URL(url); next.searchParams.set('pageToken', body.nextPageToken); c.url = next.toString(); return; }
  if (state.provider === 'microsoft' && typeof body['@odata.nextLink'] === 'string') { c.url = body['@odata.nextLink']; return; }
  if (state.provider === 'google') { if (typeof body.nextSyncToken !== 'string') throw new Error('google_calendar_sync_token_missing'); c.token = body.nextSyncToken; c.url = undefined; }
  else { if (typeof body['@odata.deltaLink'] !== 'string') throw new Error('microsoft_calendar_delta_link_missing'); c.url = body['@odata.deltaLink']; }
  if (c.full) c.reconciling = true;
  else state.phase = 'mail';
}
async function googleStep(state: SyncCheckpoint, io: SyncIO): Promise<void> {
  const m = state.google!;
  if(!m.labelsLoaded){
    const labels=await json(io,`${GMAIL}/labels`,'gmail');
    for(const label of list(labels.labels))await io.folder(label);
    const selection=(await io.selectedFolders()).sort().join('\n');
    if(m.selection!==undefined&&m.selection!==selection){state.google={phase:'baseline',selection,labelsLoaded:true};return;}
    m.selection=selection;m.labelsLoaded=true;return;
  }
  if (m.phase === 'baseline') {
    // Establish the lower bound BEFORE listing, then replay changes after it.
    const profile = await json(io, `${GMAIL}/profile`, 'gmail_profile');
    if (!profile.historyId) throw new Error('gmail_history_id_missing');
    state.google = { phase: 'full', historyId: String(profile.historyId), fullStartedAt: new Date().toISOString(), selection:m.selection, labelsLoaded:true };
    return;
  }
  if (m.pending?.length) {
    const change = m.pending[0];
    if (change.deleted) await io.deleteMessage(change.id);
    else {
      const metadata=await io.get(`${GMAIL}/messages/${encodeURIComponent(change.id)}?format=minimal`);
      if(metadata.status===404){await io.deleteMessage(change.id);m.pending.shift();return;}
      if(!metadata.ok)throw new Error(`gmail_message_http_${metadata.status}`);
      if(!(await io.shouldReadMessage(object(await metadata.json())))){await io.deleteMessage(change.id);m.pending.shift();return;}
      const response = await io.get(`${GMAIL}/messages/${encodeURIComponent(change.id)}?format=full`);
      if (response.status === 404) await io.deleteMessage(change.id);
      else { if (!response.ok) throw new Error(`gmail_message_http_${response.status}`); await io.message(object(await response.json())); }
    }
    m.pending.shift(); return;
  }
  if (m.pageLoaded) {
    if (m.nextPageToken) { m.pageToken = m.nextPageToken; m.pageLoaded = false; m.nextPageToken = undefined; }
    else if (m.phase === 'full') { if(m.fullStartedAt&&!(await io.reconcileMail(m.fullStartedAt)))return;m.phase = 'history'; m.pageToken = undefined; m.pageLoaded = false; }
    else {
      if (!m.nextHistoryId) throw new Error('gmail_history_id_missing');
      m.historyId = m.nextHistoryId; m.nextHistoryId = undefined; m.pageToken = undefined; m.pageLoaded = false; state.phase = 'complete'; return;
    }
  }
  const url = new URL(`${GMAIL}/${m.phase === 'full' ? 'messages' : 'history'}`);
  url.searchParams.set('maxResults', m.phase === 'full' ? '100' : '10');
  if (m.phase === 'full') url.searchParams.set('includeSpamTrash','true');
  if (m.phase === 'history') url.searchParams.set('startHistoryId', m.historyId!);
  if (m.pageToken) url.searchParams.set('pageToken', m.pageToken);
  const response = await io.get(url.toString());
  if (response.status === 404 && m.phase === 'history') { state.google = { phase: 'baseline' }; return; }
  if (!response.ok) throw new Error(`gmail_${m.phase === 'history' ? 'history' : 'messages'}_http_${response.status}`);
  const body = object(await response.json());
  const changes = new Map<string, boolean>();
  if (m.phase === 'full') for (const item of list(body.messages)) { if (item.id) changes.set(String(item.id), false); }
  else for (const entry of list(body.history)) {
    for (const kind of ['messagesAdded', 'labelsAdded', 'labelsRemoved', 'messagesDeleted']) for (const change of list(entry[kind])) {
      const id = object(change.message).id; if (id) changes.set(String(id), kind === 'messagesDeleted');
    }
  }
  m.pending = [...changes].map(([id, deleted]) => ({ id, deleted }));
  m.nextPageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined;
  m.nextHistoryId = typeof body.historyId === 'string' ? body.historyId : undefined;
  m.pageLoaded = true;
}
async function microsoftStep(state: SyncCheckpoint, io: SyncIO): Promise<void> {
  const m = state.microsoft!;
  if (m.discovering) {
    const url = m.discover[0];
    if (!url) {
      const removed=Object.keys(m.folders).find(id=>!m.order.includes(id));
      if(removed){if(await io.reconcileMail('9999-12-31T23:59:59.999Z',removed)){await io.removeFolder(removed);delete m.folders[removed];if(m.fullStarted)delete m.fullStarted[removed];}return;}
      m.discovering = false; return;
    }
    const body = await json(io, url, 'microsoft_folders');
    for (const folder of list(body.value)) {
      const id = String(folder.id ?? ''); if (!id) continue;
      await io.folder(folder);
      if (!m.order.includes(id)) {
        m.order.push(id);
        if (!m.folders[id]) m.folders[id] = `${GRAPH}/mailFolders/${encodeURIComponent(id)}/messages/delta?$top=25`;
        if (Number(folder.childFolderCount) > 0) m.discover.push(`${GRAPH}/mailFolders/${encodeURIComponent(id)}/childFolders?$top=50&includeHiddenFolders=true`);
      }
    }
    m.discover.shift();
    if (typeof body['@odata.nextLink'] === 'string') m.discover.unshift(body['@odata.nextLink']);
    return;
  }
  if(m.reconcileFolder){const folder=m.reconcileFolder;if(await io.reconcileMail(m.fullStarted![folder],folder)){delete m.fullStarted![folder];m.reconcileFolder=undefined;m.index++;}return;}
  const folder = m.order[m.index];
  if (!folder) { state.phase = 'complete'; return; }
  if(!(await io.selectedFolders()).includes(folder)){m.pendingUrl=undefined;m.index++;return;}
  const url = m.pendingUrl ?? m.folders[folder];
  m.fullStarted??={};
  if(!m.fullStarted[folder]&&url.includes('?$top=25'))m.fullStarted[folder]=new Date().toISOString();
  const response = await io.get(url);
  if (response.status === 410) { m.fullStarted[folder]=new Date().toISOString();m.pendingUrl = `${GRAPH}/mailFolders/${encodeURIComponent(folder)}/messages/delta?$top=25`; return; }
  if (response.status === 404) {if(await io.reconcileMail('9999-12-31T23:59:59.999Z',folder)){await io.removeFolder(folder);delete m.folders[folder];m.pendingUrl=undefined;m.index++;}return;}
  if (!response.ok) throw new Error(`microsoft_messages_http_${response.status}`);
  const body = object(await response.json());
  for (const message of list(body.value)) {
    if (message['@removed']) await io.deleteMessage(String(message.id ?? ''), folder);
    else await io.message({ ...message, parentFolderId: message.parentFolderId ?? folder });
  }
  if (typeof body['@odata.nextLink'] === 'string') m.pendingUrl = body['@odata.nextLink'];
  else { if (typeof body['@odata.deltaLink'] !== 'string') throw new Error('microsoft_message_delta_link_missing'); m.folders[folder] = body['@odata.deltaLink']; m.pendingUrl = undefined;if(m.fullStarted[folder])m.reconcileFolder=folder;else m.index++; }
}
export async function syncStep(state: SyncCheckpoint, io: SyncIO): Promise<void> {
  if (state.phase === 'calendar') await calendarStep(state, io);
  else if (state.phase === 'mail') { if (state.provider === 'google') await googleStep(state, io); else await microsoftStep(state, io); }
}
