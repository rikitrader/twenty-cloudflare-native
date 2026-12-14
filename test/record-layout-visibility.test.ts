import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { crmMetadata, crmNavigation, crmViews } from '../src/crm-metadata';
import { crmLayouts } from '../src/crm-layouts';
import { crmHarness } from './helpers/crm-harness';

// Claude audit D-1/D-2: tasks, notes and workflows must be first-class objects (nav, index view,
// record page), and record pages must show relations, which the FIELDS widget hides by design
// when it has no view (the bundle marks RELATION fields invisible), via FIELD card widgets.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const load = async () => { const metadata = await crmMetadata(h.env, h.workspace); return { metadata, layouts: await crmLayouts(h.env, h.workspace, metadata) }; };
const page = (layouts: any[], metadata: any[], name: string) => layouts.find(layout => layout.type === 'RECORD_PAGE' && layout.objectMetadataId === metadata.find(object => object.nameSingular === name).id);
const fieldName = (metadata: any[], id: string) => metadata.flatMap(object => object.fieldsList).find((field: any) => field.id === id)?.name;

describe.each(['task', 'note', 'workflow'])('%s', name => {
  it('is a navigable object with an index view and a record page', async () => {
    const { metadata, layouts } = await load();
    const object = metadata.find(item => item.nameSingular === name);
    expect(object.isSystem).toBe(false);
    expect((await crmNavigation(h.env, h.workspace, metadata)).some(item => item.targetObjectMetadataId === object.id)).toBe(true);
    expect((await crmViews(h.env, h.workspace, metadata)).some(view => view.objectMetadataId === object.id && view.key === 'INDEX')).toBe(true);
    expect(page(layouts, metadata, name)).toBeTruthy();
  });
});

it('shows Company and Point of contact on the opportunity page, with Tasks, Notes and Files tabs', async () => {
  const { metadata, layouts } = await load();
  const layout = page(layouts, metadata, 'opportunity');
  const cards = layout.tabs[0].widgets.filter((widget: any) => widget.type === 'FIELD');
  expect(cards.map((widget: any) => fieldName(metadata, widget.configuration.fieldMetadataId))).toEqual(expect.arrayContaining(['company', 'pointOfContact']));
  for (const widget of cards) expect(widget.configuration).toMatchObject({ __typename: 'FieldConfiguration', configurationType: 'FIELD', fieldDisplayMode: 'CARD' });
  expect(layout.tabs.map((tab: any) => tab.title)).toEqual(['Home', 'Tasks', 'Notes', 'Files']);
  expect(layout.tabs.slice(1).map((tab: any) => tab.widgets[0].type)).toEqual(['TASKS', 'NOTES', 'FILES']);
});

it('shows the opportunities a person is point of contact for', async () => {
  const { metadata, layouts } = await load();
  const cards = page(layouts, metadata, 'person').tabs[0].widgets.filter((widget: any) => widget.type === 'FIELD');
  expect(cards.map((widget: any) => fieldName(metadata, widget.configuration.fieldMetadataId))).toContain('opportunities');
});

it('gives a note page its body editor and targets, and a workflow page its flow', async () => {
  const { metadata, layouts } = await load();
  const note = page(layouts, metadata, 'note').tabs[0].widgets.map((widget: any) => widget.type);
  expect(note).toEqual(expect.arrayContaining(['FIELDS', 'FIELD_RICH_TEXT', 'FIELD']));
  expect(page(layouts, metadata, 'workflow').tabs[0].widgets[0].type).toBe('WORKFLOW');
  expect(page(layouts, metadata, 'workflow').tabs[0]).toMatchObject({ layoutMode: 'CANVAS', widgets: [{ position: { layoutMode: 'CANVAS' } }] });
  expect(page(layouts, metadata, 'workflowVersion').tabs[0].widgets[0].type).toBe('WORKFLOW_VERSION');
});
