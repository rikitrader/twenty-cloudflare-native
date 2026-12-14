import type { Env } from './types';
import { compatibilityId } from './compatibility-id';
import { crmMetadata, crmViews, parseMetadataJson, type MetadataRow as Row } from './crm-metadata';

type Actor = { subject: string; role: string };
const readOperations = new Set(['FindAllRecordPageLayouts', 'FindAllRecordFormPageLayouts', 'FindOnePageLayout', 'FindOnePageLayoutType']);
const writeOperations = new Set(['UpdatePageLayoutWithTabsAndWidgets', 'ResetPageLayoutToDefault', 'ResetPageLayoutTabToDefault']);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const response = (key: string, value: unknown) => Response.json({ data: { [key]: value } });
const failure = (message: string, status = 400) => Response.json({ errors: [{ message }] }, { status });

/** Real upstream PageLayout/FieldsConfiguration/FormFieldConfiguration shapes.
 * Fields widgets edit records through Twenty's normal record mutation hooks.
 * Form layouts are inert unless the separately managed creation-form flag is on. */
// Upstream configuration typenames for the record-page widgets this adapter serves.
const typedConfigurations: Record<string, string> = { TASKS: 'TasksConfiguration', NOTES: 'NotesConfiguration', FILES: 'FilesConfiguration',
  FIELD_RICH_TEXT: 'FieldRichTextConfiguration', WORKFLOW: 'WorkflowConfiguration', WORKFLOW_VERSION: 'WorkflowVersionConfiguration', WORKFLOW_RUN: 'WorkflowRunConfiguration' };
const FIELD_DISPLAY_MODES = new Set(['CARD', 'EDITOR', 'FIELD', 'TABLE', 'VIEW']);
// Relations to these objects are shown by their own tabs (Files, Tasks, Notes), not as cards.
const tabbedTargets = new Set(['attachment', 'taskTarget', 'noteTarget']);

/** Real upstream PageLayout/FieldsConfiguration/FormFieldConfiguration shapes.
 * Fields widgets edit records through Twenty's normal record mutation hooks. The FIELDS widget
 * hides relation fields when it has no view, so relations get their own FIELD (card) widgets.
 * Form layouts are inert unless the separately managed creation-form flag is on. */
export async function defaultCrmLayouts(env: Env, workspaceId: string, metadata?: Row[]): Promise<Row[]> {
  const all = metadata ?? await crmMetadata(env, workspaceId);
  const flowObjects: Record<string, string> = { workflow: 'WORKFLOW', workflowVersion: 'WORKFLOW_VERSION', workflowRun: 'WORKFLOW_RUN' };
  const objects = all.filter(object => !object.isSystem || object.nameSingular in flowObjects);
  const layouts: Row[] = [];
  for (const object of objects) {
    for (const type of ['RECORD_PAGE', 'RECORD_FORM']) {
      if (type === 'RECORD_FORM' && object.nameSingular in flowObjects) continue;
      const id = await compatibilityId(`layout:${workspaceId}:${object.nameSingular}:${type}`);
      const timestamp = object.createdAt;
      const widget = async (tabId: string, key: string, title: string, widgetType: string, configuration: Row, index: number): Promise<Row> => {
        const widgetId = await compatibilityId(`layout-widget:${id}:${key}`);
        return { __typename: 'PageLayoutWidget', id: widgetId, universalIdentifier: widgetId, applicationId: null,
          isSystemSideEffect: false, title, type: widgetType, objectMetadataId: object.id,
          createdAt: timestamp, updatedAt: timestamp, deletedAt: null, isActive: true, conditionalDisplay: null, conditionalAvailabilityExpression: null,
          gridPosition: null, position: { __typename: 'PageLayoutWidgetVerticalListPosition', layoutMode: 'VERTICAL_LIST', index, heightBehavior: 'FIT_CONTENT' },
          configuration, pageLayoutTabId: tabId };
      };
      const tab = async (key: string, title: string, icon: string, position: number, build: (tabId: string) => Promise<Row[]>, layoutMode = 'VERTICAL_LIST'): Promise<Row> => {
        // The first tab keeps its historical "details" id so stored overrides stay attached.
        const tabId = await compatibilityId(`layout-tab:${id}:${key}`);
        return { __typename: 'PageLayoutTab', id: tabId, universalIdentifier: tabId, applicationId: null, isSystemSideEffect: false,
          title, icon, position, layoutMode, widgets: await build(tabId), pageLayoutId: id,
          isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
      };
      const typed = (tabId: string, widgetType: string, title: string) => widget(tabId, widgetType.toLowerCase(), title, widgetType, { __typename: typedConfigurations[widgetType], configurationType: widgetType }, 0);
      let tabs: Row[];
      if (type === 'RECORD_FORM') {
        const fields = object.fieldsList.filter((field: Row) => field.isActive && field.writability === 'OPEN' && field.isUIEditable && field.relation?.type !== 'ONE_TO_MANY');
        tabs = [await tab('details', 'Details', 'IconListDetails', 0, async tabId => Promise.all(fields.map((field: Row, index: number) =>
          widget(tabId, field.id, field.label, 'FORM_FIELD', { __typename: 'FormFieldConfiguration', configurationType: 'FORM_FIELD', fieldMetadataId: field.id }, index))))];
      } else if (object.nameSingular in flowObjects) {
        const widgetType = flowObjects[object.nameSingular];
        // The flow canvas only gets height on a CANVAS tab; in a vertical list it collapses to nothing.
        tabs = [await tab('details', 'Flow', 'IconSettingsAutomation', 0, async tabId => [{ ...await typed(tabId, widgetType, 'Flow'),
          position: { __typename: 'PageLayoutWidgetCanvasPosition', layoutMode: 'CANVAS' } }], 'CANVAS')];
      } else {
        const activity = object.nameSingular === 'task' || object.nameSingular === 'note';
        const relations = object.fieldsList.filter((field: Row) => field.isActive && ['RELATION', 'MORPH_RELATION'].includes(field.type) &&
          field.relation?.targetObjectMetadata?.nameSingular !== 'attachment' && (activity || !tabbedTargets.has(field.relation?.targetObjectMetadata?.nameSingular)));
        tabs = [await tab('details', 'Home', 'IconHome', 0, async tabId => {
          const widgets: Row[] = [await widget(tabId, 'fields', 'Fields', 'FIELDS', { __typename: 'FieldsConfiguration', configurationType: 'FIELDS', viewId: null, newFieldDefaultVisibility: true, shouldAllowUserToSeeHiddenFields: true }, 0)];
          if (activity) widgets.push(await widget(tabId, 'body', 'Body', 'FIELD_RICH_TEXT', { __typename: 'FieldRichTextConfiguration', configurationType: 'FIELD_RICH_TEXT' }, widgets.length));
          for (const field of relations) widgets.push(await widget(tabId, `relation:${field.id}`, field.label, 'FIELD',
            { __typename: 'FieldConfiguration', configurationType: 'FIELD', fieldDisplayMode: 'CARD', fieldMetadataId: field.id, viewId: null, nestedRelationFieldMetadataId: null, isUIEditable: true }, widgets.length));
          return widgets;
        })];
        if (!activity) tabs.push(
          await tab('tasks', 'Tasks', 'IconCheckbox', 1, async tabId => [await typed(tabId, 'TASKS', 'Tasks')]),
          await tab('notes', 'Notes', 'IconNotes', 2, async tabId => [await typed(tabId, 'NOTES', 'Notes')]));
        // Tasks and notes take attachments too (crm_attachments target_type task / note).
        tabs.push(await tab('files', 'Files', 'IconPaperclip', tabs.length, async tabId => [await typed(tabId, 'FILES', 'Files')]));
      }
      layouts.push({ __typename: 'PageLayout', id, universalIdentifier: id, applicationId: null,
        name: `${object.labelSingular} ${type === 'RECORD_FORM' ? 'creation form' : 'record page'}`, objectMetadataId: object.id, type,
        isSystemSideEffect: false, isFirstTabPinned: false, defaultTabToFocusOnMobileAndSidePanelId: tabs[0].id,
        createdAt: timestamp, updatedAt: timestamp, deletedAt: null, tabs });
    }
  }
  return layouts;
}

function validatedStoredLayout(candidate: unknown, baseline: Row, object: Row, views: Row[]): Row | null {
  if (candidate === null || typeof candidate !== 'object') return null;
  const layout = candidate as Row;
  if (!uuid(layout.id) || layout.objectMetadataId !== object.id || layout.type !== baseline.type ||
      typeof layout.createdAt !== 'string' || !Number.isFinite(Date.parse(layout.createdAt)) ||
      typeof layout.updatedAt !== 'string' || !Number.isFinite(Date.parse(layout.updatedAt)) ||
      !Array.isArray(layout.tabs)) return null;
  try {
    // Stored documents have exactly the same trust boundary as mutation inputs.
    // Rebuild GraphQL union typenames instead of trusting persisted JSON to carry
    // them, and validate every field/view/child ID against this tenant's metadata.
    const normalized = normalizeUpdate(layout, { ...baseline, id: layout.id, universalIdentifier: layout.id }, object, views, layout.updatedAt);
    if (layout.tabs.some((tab: Row) => tab.pageLayoutId !== layout.id || tab.isActive !== true ||
      tab.widgets.some((widget: Row) => widget.isActive !== true))) return null;
    normalized.createdAt = layout.createdAt;
    normalized.updatedAt = layout.updatedAt;
    return normalized;
  } catch { return null; }
}

export async function crmLayouts(env: Env, workspaceId: string, metadata?: Row[]): Promise<Row[]> {
  const objects = metadata ?? await crmMetadata(env, workspaceId);
  const defaults = await defaultCrmLayouts(env, workspaceId, objects);
  // Existing valid layout records remain in effect. Malformed legacy records are
  // not deleted; they cannot satisfy the native GraphQL layout contract.
  const legacy = await env.CRM_DB!.prepare("SELECT value_json FROM workspace_settings WHERE workspace_id = ? AND setting_key = 'pageLayouts'").bind(workspaceId).first<{ value_json: string }>();
  const raw = parseMetadataJson(legacy?.value_json, {});
  const legacyLayouts: Row[] = raw !== null && typeof raw === 'object' ? Object.values(raw) : [];
  const overrides = await env.CRM_DB!.prepare("SELECT setting_key,value_json FROM workspace_settings WHERE workspace_id = ? AND setting_key LIKE 'crm.layout:%'").bind(workspaceId).all<Row>();
  const views = legacyLayouts.length || overrides.results.length ? await crmViews(env, workspaceId, objects) : [];
  return defaults.map(defaultLayout => {
    const object = objects.find(object => object.id === defaultLayout.objectMetadataId)!;
    let layout = legacyLayouts.map(candidate => validatedStoredLayout(candidate, defaultLayout, object, views)).find(Boolean) ?? defaultLayout;
    const stored = overrides.results.find(row => row.setting_key === `crm.layout:${layout.id}`);
    const candidate = parseMetadataJson(stored?.value_json, null);
    const validated = validatedStoredLayout(candidate, layout, object, views);
    if (validated && validated.id === layout.id) layout = validated;
    return { ...layout, __typename: 'PageLayout' };
  });
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160) throw new Error(`${name} must contain 1–160 characters`);
  return value;
}

function normalizePosition(input: unknown, mode: string, index: number): Row {
  const position = input !== null && typeof input === 'object' ? input as Row : { layoutMode: mode, index };
  if (position.layoutMode !== mode) throw new Error('Widget position must match its tab layout mode');
  if (mode === 'VERTICAL_LIST') {
    if (!Number.isSafeInteger(position.index) || position.index < 0 || position.index > 1000) throw new Error('Invalid vertical-list position');
    if (position.heightBehavior != null && !['FIT_CONTENT', 'TAB_VIEWPORT'].includes(position.heightBehavior)) throw new Error('Invalid widget height behavior');
    return { __typename: 'PageLayoutWidgetVerticalListPosition', layoutMode: mode, index: position.index, heightBehavior: position.heightBehavior ?? 'FIT_CONTENT' };
  }
  for (const key of ['column', 'row', 'columnSpan', 'rowSpan']) if (!Number.isSafeInteger(position[key]) || position[key] < (key.endsWith('Span') ? 1 : 0) || position[key] > 1000) throw new Error('Invalid widget grid position');
  return { __typename: 'PageLayoutWidgetGridPosition', layoutMode: mode, column: position.column, row: position.row, columnSpan: position.columnSpan, rowSpan: position.rowSpan };
}

function normalizeUpdate(input: Row, current: Row, object: Row, views: Row[], timestamp = new Date().toISOString()): Row {
  if (input.type !== current.type || input.objectMetadataId != null && input.objectMetadataId !== object.id) throw new Error('A layout cannot be moved to another object or type');
  if (!Array.isArray(input.tabs) || input.tabs.length === 0 || input.tabs.length > 20) throw new Error('A layout requires 1–20 tabs');
  const now = timestamp;
  const ids = new Set<string>([current.id]);
  const claimId = (id: unknown) => { if (!uuid(id) || ids.has(id)) throw new Error('Layout IDs must be valid and distinct'); ids.add(id); return id; };
  const tabs = input.tabs.map((tab: Row, tabIndex: number) => {
    if (tab === null || typeof tab !== 'object') throw new Error('Invalid tab');
    const id = claimId(tab.id);
    const mode = tab.layoutMode ?? 'VERTICAL_LIST';
    if (!['VERTICAL_LIST', 'GRID'].includes(mode)) throw new Error('Supported layout modes are VERTICAL_LIST and GRID');
    if (!Number.isFinite(tab.position) || tab.position < 0) throw new Error('Invalid tab position');
    if (!Array.isArray(tab.widgets) || tab.widgets.length > 100) throw new Error('A tab may contain at most 100 widgets');
    const oldTab = current.tabs.find((item: Row) => item.id === id);
    const widgets = tab.widgets.map((widget: Row, index: number) => {
      if (widget === null || typeof widget !== 'object') throw new Error('Invalid widget');
      const widgetId = claimId(widget.id);
      if (widget.pageLayoutTabId !== id || widget.objectMetadataId != null && widget.objectMetadataId !== object.id) throw new Error('Widget must belong to its tab and object');
      if (widget.conditionalDisplay != null || widget.conditionalAvailabilityExpression != null) throw new Error('Conditional widget rules are not supported by this layout adapter');
      const config = widget.configuration;
      if (config === null || typeof config !== 'object') throw new Error('Widget configuration required');
      let configuration: Row;
      if (current.type === 'RECORD_PAGE' && widget.type === 'FIELDS' && config.configurationType === 'FIELDS') {
        if (config.viewId != null && !views.some(view => view.id === config.viewId && view.objectMetadataId === object.id)) throw new Error('Fields view not found in this object');
        configuration = { __typename: 'FieldsConfiguration', configurationType: 'FIELDS', viewId: config.viewId ?? null,
          newFieldDefaultVisibility: config.newFieldDefaultVisibility !== false, shouldAllowUserToSeeHiddenFields: config.shouldAllowUserToSeeHiddenFields === true };
      } else if (current.type === 'RECORD_FORM' && widget.type === 'FORM_FIELD' && config.configurationType === 'FORM_FIELD') {
        if (!object.fieldsList.some((field: Row) => field.id === config.fieldMetadataId && field.writability === 'OPEN' && field.isUIEditable)) throw new Error('Editable field not found in this object');
        configuration = { __typename: 'FormFieldConfiguration', configurationType: 'FORM_FIELD', fieldMetadataId: config.fieldMetadataId };
      } else if (current.type === 'RECORD_PAGE' && widget.type === 'FIELD' && config.configurationType === 'FIELD') {
        if (!object.fieldsList.some((field: Row) => field.id === config.fieldMetadataId)) throw new Error('Field not found in this object');
        configuration = { __typename: 'FieldConfiguration', configurationType: 'FIELD', fieldDisplayMode: FIELD_DISPLAY_MODES.has(config.fieldDisplayMode) ? config.fieldDisplayMode : 'CARD',
          fieldMetadataId: config.fieldMetadataId, viewId: null, nestedRelationFieldMetadataId: null, isUIEditable: config.isUIEditable !== false };
      } else if (current.type === 'RECORD_PAGE' && typedConfigurations[widget.type] && config.configurationType === widget.type) {
        configuration = { __typename: typedConfigurations[widget.type], configurationType: widget.type };
      } else throw new Error('Unsupported widget for this layout adapter');
      const old = oldTab?.widgets.find((item: Row) => item.id === widgetId);
      const position = normalizePosition(widget.position, mode, index);
      return { __typename: 'PageLayoutWidget', id: widgetId, universalIdentifier: widgetId, applicationId: null, isSystemSideEffect: false,
        title: text(widget.title, 'Widget title'), type: widget.type, objectMetadataId: object.id, pageLayoutTabId: id,
        createdAt: old?.createdAt ?? now, updatedAt: now, deletedAt: null, isActive: true, conditionalDisplay: null, conditionalAvailabilityExpression: null,
        position, gridPosition: mode === 'GRID' ? { __typename: 'GridPosition', column: position.column, row: position.row, columnSpan: position.columnSpan, rowSpan: position.rowSpan } : null, configuration };
    });
    return { __typename: 'PageLayoutTab', id, universalIdentifier: id, applicationId: null, isSystemSideEffect: false,
      title: text(tab.title, 'Tab title'), icon: typeof tab.icon === 'string' ? tab.icon.slice(0, 80) : null, position: tab.position ?? tabIndex,
      layoutMode: mode, widgets, pageLayoutId: current.id, isActive: true, createdAt: oldTab?.createdAt ?? now, updatedAt: now, deletedAt: null };
  });
  return { ...current, name: text(input.name, 'Layout name'), isFirstTabPinned: input.isFirstTabPinned === true, tabs,
    defaultTabToFocusOnMobileAndSidePanelId: tabs.some((tab: Row) => tab.id === current.defaultTabToFocusOnMobileAndSidePanelId) ? current.defaultTabToFocusOnMobileAndSidePanelId : tabs[0].id, updatedAt: now };
}

/** Invoke after workspace membership authorization, before legacy broad regex
 * dispatchers or workspaceBootstrap (which historically intercepted these reads). */
export async function handleCrmLayouts(op: string, env: Env, workspaceId: string, vars: Row = {}, actor?: Actor): Promise<Response | null> {
  if (!readOperations.has(op) && !writeOperations.has(op)) return null;
  const objects = await crmMetadata(env, workspaceId);
  const layouts = await crmLayouts(env, workspaceId, objects);
  if (op === 'FindAllRecordPageLayouts' || op === 'FindAllRecordFormPageLayouts') return response('getPageLayouts', layouts.filter(layout => layout.type === (op === 'FindAllRecordPageLayouts' ? 'RECORD_PAGE' : 'RECORD_FORM')));
  const requestedId = vars.id;
  const current = op === 'ResetPageLayoutTabToDefault'
    ? layouts.find(layout => layout.tabs.some((tab: Row) => tab.id === requestedId))
    : layouts.find(layout => layout.id === requestedId);
  if (!current) return failure('Page layout not found', 404);
  if (readOperations.has(op)) return response('getPageLayout', current);
  if (!actor || !['owner', 'admin'].includes(actor.role)) return failure('Workspace administrator required', 403);
  let updated: Row;
  if (op === 'ResetPageLayoutToDefault' || op === 'ResetPageLayoutTabToDefault') {
    const defaults = await defaultCrmLayouts(env, workspaceId, objects);
    const baseline = defaults.find(layout => layout.objectMetadataId === current.objectMetadataId && layout.type === current.type)!;
    if (op === 'ResetPageLayoutTabToDefault') {
      const replacement = baseline.tabs.find((tab: Row) => tab.id === requestedId);
      if (!replacement) return failure('Only a default page-layout tab can be reset', 400);
      updated = { ...current, updatedAt: new Date().toISOString(), tabs: current.tabs.map((tab: Row) => tab.id === requestedId ? { ...replacement, pageLayoutId: current.id } : tab) };
    } else {
      updated = baseline;
      updated.id = current.id;
      updated.universalIdentifier = current.id;
      updated.tabs.forEach((tab: Row) => { tab.pageLayoutId = current.id; });
    }
  } else {
    try { updated = normalizeUpdate(vars.input ?? {}, current, objects.find(object => object.id === current.objectMetadataId)!, await crmViews(env, workspaceId, objects)); }
    catch (error) { return failure(error instanceof Error ? error.message : 'Invalid page layout'); }
  }
  await env.CRM_DB!.prepare('INSERT INTO workspace_settings (workspace_id,setting_key,value_json,updated_at,updated_by) VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by')
    .bind(workspaceId, `crm.layout:${current.id}`, JSON.stringify(updated), new Date().toISOString(), actor.subject).run();
  if (op === 'ResetPageLayoutTabToDefault') return response('resetPageLayoutTabToDefault', updated.tabs.find((tab: Row) => tab.id === requestedId));
  return response(op === 'ResetPageLayoutToDefault' ? 'resetPageLayoutToDefault' : 'updatePageLayoutWithTabsAndWidgets', updated);
}
