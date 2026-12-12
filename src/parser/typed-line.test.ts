import { describe, it, expect } from 'vitest';
import { unwrap, readString, readRenamedString, readEnum, readRef, type TypedLine } from './typed-line.js';
import { recordToEntity, type RawRecord } from './tokenizer.js';

// web-ifc value/enum/handle box shapes.
const label = (v: string) => ({ value: v, type: 1, name: 'IfcLabel' });
const enumTok = (v: string) => ({ value: v, type: 3 });
const ref = (id: number) => ({ value: id, type: 5 });
const real = (v: number) => ({ value: v, type: 4, name: 'IfcReal' });
// web-ifc 0.0.77 measure envelope: no `value`, the authored literal is `_internalValue`.
const measure = (internal: string, representation: number) => ({
  type: 4, _internalValue: internal, _representationValue: representation, name: 'IfcReal',
});

describe('typed-line readers', () => {
  it('unwraps boxed values, leaves primitives, maps null', () => {
    expect(unwrap(label('Wall-01'))).toBe('Wall-01');
    expect(unwrap(real(2.5))).toBe(2.5);
    expect(unwrap(null)).toBeNull();
    expect(unwrap(42)).toBe(42);
  });

  it('unwraps the measure envelope, preferring the authored literal', () => {
    // IfcSurfaceStyleRefraction(#1, RefractionIndex) arrives this way and must not
    // be stored as NULL just because it has no `value` key.
    expect(unwrap(measure('42.', 42))).toBe('42.');
    expect(readString({ RefractionIndex: measure('42.', 42) }, 'RefractionIndex')).toBe('42.');
    expect(readRef({ RefractionIndex: measure('42.', 42) }, 'RefractionIndex')).toBeNull();
  });

  it('readString rejects refs and empty strings', () => {
    const line: TypedLine = { Name: label('Basic Wall'), Placement: ref(99), Blank: label('  ') };
    expect(readString(line, 'Name')).toBe('Basic Wall');
    expect(readString(line, 'Placement')).toBeNull(); // a handle is never a field value
    expect(readString(line, 'Blank')).toBeNull();
    expect(readString(line, 'Missing')).toBeNull();
  });

  it('readEnum returns enum literals as-is, including NOTDEFINED / USERDEFINED', () => {
    // NOTDEFINED / USERDEFINED are valid IFC enum values — the attribute is
    // defined in the IFC sense, so they are kept (not dropped to null).
    expect(readEnum({ PredefinedType: enumTok('STANDARD') }, 'PredefinedType')).toBe('STANDARD');
    expect(readEnum({ PredefinedType: enumTok('NOTDEFINED') }, 'PredefinedType')).toBe('NOTDEFINED');
    expect(readEnum({ PredefinedType: enumTok('USERDEFINED') }, 'PredefinedType')).toBe('USERDEFINED');
  });

  it('readRef returns the express id a handle points to', () => {
    expect(readRef({ Unit: ref(17) }, 'Unit')).toBe(17);
    expect(readRef({ Unit: label('x') }, 'Unit')).toBeNull();
  });
});

describe('recordToEntity — typed line path (schema-robust)', () => {
  // A typed line gives named attributes regardless of arg order. The `args`
  // string is deliberately empty here to prove fields come from the typed line,
  // not from positional parsing.
  it('extracts Tag and PredefinedType by name, not by arg index', () => {
    const rec: RawRecord = {
      id: 42,
      type: 'IFCWALL',
      args: '',
      line: {
        GlobalId: label('3vB2_xQ...'),
        Name: label('Basic Wall:Interior'),
        Tag: label('331874'),
        PredefinedType: enumTok('SOLIDWALL'),
      },
    };
    const e = recordToEntity(rec);
    expect(e.name).toBe('Basic Wall:Interior');
    expect(e.globalId).toBe('3vB2_xQ...');
    expect(e.tag).toBe('331874');
    expect(e.predefinedType).toBe('SOLIDWALL');
  });

  it('reads Name at the same attribute for a property (no NAME_AT_ARG0 split)', () => {
    const rec: RawRecord = {
      id: 7,
      type: 'IFCPROPERTYSINGLEVALUE',
      args: '',
      line: { Name: label('FireRating'), NominalValue: label('2HR'), Unit: ref(5) },
    };
    const e = recordToEntity(rec);
    expect(e.name).toBe('FireRating');
    expect(e.propValue).toBe('2HR');
    // Unit is a #ref resolved in PB-B, never captured as an inline label here.
    expect(e.propUnit ?? null).toBeNull();
  });

  it('decodes a numeric quantity value from its typed attribute', () => {
    const rec: RawRecord = {
      id: 9,
      type: 'IFCQUANTITYAREA',
      args: '',
      line: { Name: label('NetSideArea'), Unit: ref(3), AreaValue: real(12.5) },
    };
    const e = recordToEntity(rec);
    expect(e.qtyValue).toBe('12.5');
  });

  it('decodes a measure-envelope attribute (web-ifc 0.0.77) into the raw list', () => {
    const rec: RawRecord = {
      id: 9,
      type: 'IFCQUANTITYAREA',
      args: '',
      line: { Name: label('NetSideArea'), AreaValue: measure('12.5', 12.5) },
    };
    const e = recordToEntity(rec);
    expect(e.qtyValue).toBe('12.5');
    expect(e.rawAttributes?.find(a => a.name === 'AreaValue')?.value).toBe('12.5');
  });
  // BUG-4: reading by name is robust about attribute *order*, not attribute *names*.
  // IfcClassificationReference.Identification is `ItemReference` in IFC2X3, so an IFC2X3
  // model's classification codes all read as null and no classification facet matching a
  // code could pass. See ADR 0001 D4 in the IDS tool repository.
  it('reads an attribute IFC renamed between schemas under either name', () => {
    const ifc4: TypedLine = { Location: null, Identification: label('11'), Name: null, ReferencedSource: ref(19) };
    const ifc2x3: TypedLine = { Location: null, ItemReference: label('11'), Name: null, ReferencedSource: ref(19) };
    expect(readRenamedString(ifc4, 'Identification')).toBe('11');
    expect(readRenamedString(ifc2x3, 'Identification')).toBe('11');
    // The plain reader is why the IFC2X3 case was null before the alias existed.
    expect(readString(ifc2x3, 'Identification')).toBeNull();
  });

  it('prefers the current name when a line somehow carries both', () => {
    const both: TypedLine = { Identification: label('new'), ItemReference: label('old') };
    expect(readRenamedString(both, 'Identification')).toBe('new');
  });

  it('does not invent an alias for an attribute that is simply absent', () => {
    expect(readRenamedString({ Name: label('x') }, 'Identification')).toBeNull();
    expect(readRenamedString({ Name: label('x') }, 'Tag')).toBeNull();
  });

  it('carries the IFC2X3 classification code onto the entity', () => {
    const rec: RawRecord = {
      id: 27,
      type: 'IFCCLASSIFICATIONREFERENCE',
      args: '',
      line: { Location: null, ItemReference: label('11'), Name: null, ReferencedSource: ref(19) },
    };
    expect(recordToEntity(rec).identification).toBe('11');
  });
});
