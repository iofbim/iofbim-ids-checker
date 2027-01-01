import { beforeEach, describe, it, expect, vi } from 'vitest';
import { tableFromIPC } from 'apache-arrow';
import { ingestModel, predefinedPropertyRows } from './ingest.js';
import { prepareTables, TABLE_NAMES, type PreparedTables } from './tables.js';
import type { IfcEntity, ParsedModel, RawAttribute } from '../parser/types.js';

const db = vi.hoisted(() => ({ filled: [] as Array<[string, Uint8Array]>, done: Promise.resolve() as Promise<void> }));
vi.mock('./client.js', () => ({
  getDb: async () => ({ connect: async () => ({
    query: async () => undefined,
    insertArrowFromIPCStream: async (bytes: Uint8Array, { name }: { name: string }) => { db.filled.push([name, bytes]); },
    close: async () => undefined,
  }) }),
  setIngestPromise: (_: string, p: Promise<void>) => { db.done = p; },
}));

function pset(rawAttributes: RawAttribute[]): IfcEntity {
  return { id: 8, type: 'IFCDOORPANELPROPERTIES', name: 'Foo_Bar', rawAttributes };
}

describe('predefinedPropertyRows', () => {
  // Values mirror the web-ifc typed line of an IfcDoorPanelProperties
  // (pass-predefined_properties_are_supported_but_discouraged_1_2.ifc).
  it('exposes the schema attributes by name and skips IfcRoot fields', () => {
    const rows = predefinedPropertyRows(
      pset([
        { name: 'GlobalId', ref: null, value: '16MocU_IDOF8_x3Iqllz0d' },
        { name: 'OwnerHistory', ref: null, value: null },
        { name: 'Name', ref: null, value: 'Foo_Bar' },
        { name: 'Description', ref: null, value: null },
        { name: 'PanelDepth', ref: null, value: null },
        { name: 'PanelOperation', ref: null, value: 'SWINGING' },
        { name: 'PanelWidth', ref: null, value: null },
        { name: 'PanelPosition', ref: null, value: 'LEFT' },
        { name: 'ShapeAspectStyle', ref: 42, value: '#42' },
      ]),
    );
    expect(rows).toEqual([
      { name: 'PanelOperation', value: 'SWINGING' },
      { name: 'PanelPosition', value: 'LEFT' },
    ]);
  });

  it('skips empty and value-less attributes, and fans a SET/LIST out per member', () => {
    const rows = predefinedPropertyRows(
      pset([
        { name: 'PanelOperation', ref: null, value: '' },
        { name: 'PanelWidth', ref: null, value: null },
        { name: 'SomeList', ref: null, value: 'A, B (+1)', values: ['A', 'B', 'C'] },
      ]),
    );
    expect(rows).toEqual([
      { name: 'SomeList', value: 'A' },
      { name: 'SomeList', value: 'B' },
      { name: 'SomeList', value: 'C' },
    ]);
  });
});

describe('ingestModel', () => {
  const model = (modelId: string): ParsedModel => ({
    modelId, sha256: modelId, filename: 'a.ifc', schema: 'IFC4', accentColor: '',
    entities: new Map<number, IfcEntity>([
      [1, { id: 1, type: 'IFCWALL', name: 'W', rawAttributes: [{ name: 'Name', ref: null, value: 'W' }] } as IfcEntity],
      [2, { id: 2, type: 'IFCPROPERTYSET', name: 'P' } as IfcEntity],
      [3, { id: 3, type: 'IFCPROPERTYSINGLEVALUE', name: 'Width', propValue: '5' } as IfcEntity],
    ]),
    triples: [{ subject: 1, predicate: 'IfcRelDefinesByProperties', object: 2 }, { subject: 2, predicate: 'hasProperty', object: 3 }],
  });
  const fill = async (m: ParsedModel, prepared?: Promise<PreparedTables | null>): Promise<typeof db.filled> => {
    db.filled = [];
    ingestModel(m, prepared);
    await db.done;
    return db.filled;
  };
  /** What the bytes say: Arrow numbers its dictionaries on, so the bytes themselves differ each time. */
  const read = (filled: typeof db.filled): unknown[] => filled.map(([name, bytes]) => [name, tableFromIPC(bytes).toArray().map(row => row.toJSON())]);
  let own: unknown[];
  beforeEach(async () => { own = read(await fill(model('m'))); });

  it('fills every table, in order', () => expect(db.filled.map(([name]) => name)).toEqual([...TABLE_NAMES]));

  it('takes the rows made ahead as they are', async () => {
    const prepared = prepareTables(model('m'));
    const filled = await fill(model('m'), Promise.resolve(prepared));
    expect(read(filled)).toEqual(own);
    expect(filled[0]![1]).toBe(prepared.tables.entities);
  });

  it('makes them itself when there are none, or those of another model', async () => {
    expect(read(await fill(model('m'), Promise.resolve(null)))).toEqual(own);
    expect(read(await fill(model('m'), Promise.reject(new Error('the worker is gone'))))).toEqual(own);
    expect(read(await fill(model('m'), Promise.resolve(prepareTables(model('other')))))).toEqual(own);
  });
});
