import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { objectMetadataId } from '../src/crm-metadata';
import { crmHarness } from './helpers/crm-harness';

// Codex P1 #4: structured custom fields on core objects could be created but never saved.
// Fields are created and written exactly as the frontend does (CreateOneFieldMetadataItem,
// then UpdateOnePerson($idToUpdate, $input)).
type Harness = ReturnType<typeof crmHarness>;
let h: Harness;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown>) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: `mutation ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  return { status: response.status, body, data: body.data?.[root] };
};
const createField = async (name: string, type: string, options?: unknown) => gql('CreateOneFieldMetadataItem', 'createOneField', { input: { field: { objectMetadataId: await objectMetadataId(h.workspace, 'person'), name, label: name, type, ...(options ? { options } : {}) } } });
const person = async () => (await gql('CreateOnePerson', 'createPerson', { input: { name: { firstName: 'Ana', lastName: 'Vega' }, email: 'ana@example.test' } })).data.id as string;

describe('structured custom fields on Person', () => {
  it.each([
    ['CURRENCY', 'budget', { amountMicros: 12_500_000_000, currencyCode: 'USD' }],
    ['ADDRESS', 'property', { addressStreet1: '1 Main St', addressStreet2: '', addressCity: 'Pasadena', addressState: 'CA', addressCountry: 'United States', addressPostcode: '91101', addressLat: 34.14, addressLng: -118.14 }],
    ['RICH_TEXT', 'notesRich', { blocknote: '[{"type":"paragraph"}]', markdown: 'Leak over garage' }],
    ['MULTI_SELECT', 'roofTypes', ['tile', 'shingle'], [{ value: 'tile', label: 'Tile' }, { value: 'shingle', label: 'Shingle' }, { value: 'metal', label: 'Metal' }]],
    ['PHONES', 'altPhones', { primaryPhoneNumber: '8185550199', primaryPhoneCountryCode: 'US', primaryPhoneCallingCode: '+1', additionalPhones: [] }],
  ])('creates a %s field and saves a value through UpdateOnePerson', async (type, name, value, options) => {
    const field = await createField(name, type, options);
    expect(field.status, JSON.stringify(field.body)).toBe(200);
    const id = await person();
    const saved = await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: id, input: { [name]: value } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.data[name]).toMatchObject(Array.isArray(value) ? value : (value as object));
  });

  it('rejects malformed composite values and options outside a multi-select', async () => {
    await createField('budget', 'CURRENCY');
    await createField('roofTypes', 'MULTI_SELECT', [{ value: 'tile', label: 'Tile' }]);
    const id = await person();
    for (const input of [{ budget: { amountMicros: 'lots', currencyCode: 'USD' } }, { budget: { amountMicros: 1, currencyCode: 'dollars' } }, { roofTypes: ['slate'] }, { budget: 'free' }])
      expect((await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: id, input })).status).toBe(400);
  });

  it('no longer offers an ACTOR field that could never be saved', async () => {
    expect((await createField('owner', 'ACTOR')).status).toBe(400);
  });
});

describe('Person phone field', () => {
  it('stores and returns Phones on every Person, and filters by number', async () => {
    const id = await person();
    const phones = { primaryPhoneNumber: '6265550100', primaryPhoneCountryCode: 'US', primaryPhoneCallingCode: '+1', additionalPhones: [{ number: '8185550199', countryCode: 'US', callingCode: '+1' }] };
    const saved = await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: id, input: { phones } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.data.phones).toMatchObject(phones);
    const found = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'FindManyPeople', variables: { filter: { phones: { primaryPhoneNumber: { ilike: '%555%' } } }, limit: 10 }, query: 'query FindManyPeople { people { id } }' }) }), h.env))!;
    expect(((await found.json()) as any).data.people.edges.map((edge: any) => edge.node.id)).toEqual([id]);
  });

  it('shows a website lead\'s legacy text phone as Phones until a real value is saved', async () => {
    const id = await person();
    h.db.prepare("UPDATE contacts SET custom_fields_json = json_set(custom_fields_json, '$.phone', '+16265550100') WHERE id = ?").run(id);
    const found = await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'FindOnePerson', variables: { objectRecordId: id }, query: 'query FindOnePerson { person { id } }' }) }), h.env);
    expect(((await found!.json()) as any).data.person.phones).toMatchObject({ primaryPhoneNumber: '6265550100', primaryPhoneCallingCode: '+1', primaryPhoneCountryCode: 'US' });
  });
});
