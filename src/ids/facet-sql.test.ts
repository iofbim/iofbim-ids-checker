import { describe, it, expect } from 'vitest';
import { facetToSql, facetToValueSql, restrictionToSql } from './facet-sql.js';
import type { IdsFacet, IdsValueRestriction } from './types.js';
import { IFC2X3_TYPE_MAP } from './ifc2x3-type-map.generated.js';

describe('restrictionToSql', () => {
  it('undefined restriction → presence check', () => {
    expect(restrictionToSql('e.name', undefined)).toEqual({ sql: 'e.name IS NOT NULL', params: [] });
  });

  it('simpleValue → case-sensitive equality with bound param', () => {
    const p = restrictionToSql('e.name', { kind: 'simpleValue', value: 'Wall A' });
    expect(p.sql).toBe('e.name = ?');
    expect(p.params).toEqual(['Wall A']);
  });

  it('numeric simpleValue → text match or the number within the IDS tolerance', () => {
    const p = restrictionToSql('pp.value', { kind: 'simpleValue', value: '100000.' });
    expect(p.sql).toBe('(pp.value = ? OR TRY_CAST(pp.value AS DOUBLE) BETWEEN ? AND ?)');
    expect(p.params[0]).toBe('100000.');
    expect(p.params[1]).toBeCloseTo(99999.899999, 9);
    expect(p.params[2]).toBeCloseTo(100000.100001, 9);
  });

  it('numeric tolerance bound is exactly representable decimal (widened by a rounding guard)', () => {
    // tolerance/pass-comparison_tolerance_for_floating_point_negative_low_number_upper_bound:
    // v = -0.0000001, the accepted value is the exact decimal upper bound
    // 0.0000009000001, which binary n + d lands just below.
    const p = restrictionToSql('pp.value', { kind: 'simpleValue', value: '-0.0000001' });
    expect(p.params[2]!).toBeGreaterThanOrEqual(0.0000009000001);
    // … while a fail value one step beyond the bound stays outside.
    expect(p.params[2]!).toBeLessThan(0.00000090000011);
    const q = restrictionToSql('pp.value', { kind: 'simpleValue', value: '0.0000001' });
    expect(q.params[1]!).toBeLessThanOrEqual(-0.0000009000001);
    expect(q.params[1]!).toBeGreaterThan(-0.00000090000011);
  });

  it('boolean simpleValue → lower-case compare (IFC stores TRUE / FALSE)', () => {
    expect(restrictionToSql('e.name', { kind: 'simpleValue', value: 'true' })).toEqual({ sql: 'lower(e.name) = ?', params: ['true'] });
  });

  it('length → string length bounds', () => {
    const p = restrictionToSql('e.name', { kind: 'length', minLength: 2, maxLength: 3 });
    expect(p.sql).toBe('(e.name IS NOT NULL AND length(e.name) >= ? AND length(e.name) <= ?)');
    expect(p.params).toEqual([2, 3]);
  });

  it('enumeration → one equality per value, ORed', () => {
    const p = restrictionToSql('e.ifc_type', { kind: 'enumeration', values: ['IFCDOOR', 'IFCWINDOW'] });
    expect(p.sql).toBe('(e.ifc_type = ? OR e.ifc_type = ?)');
    expect(p.params).toEqual(['IFCDOOR', 'IFCWINDOW']);
  });

  it('empty enumeration → always false', () => {
    expect(restrictionToSql('e.ifc_type', { kind: 'enumeration', values: [] })).toEqual({ sql: '1=0', params: [] });
  });

  it('pattern → regexp_full_match (anchored like XSD), case-sensitive', () => {
    const p = restrictionToSql('e.name', { kind: 'pattern', pattern: '^FD\\d+$' });
    expect(p.sql).toBe('regexp_full_match(e.name, ?)');
    expect(p.params).toEqual(['^FD\\d+$']);
  });

  it('bounds → SI numeric column comparison, inclusivity respected', () => {
    const p = restrictionToSql('pp.value', {
      kind: 'bounds', min: 10, max: 20, minInclusive: true, maxInclusive: false,
    }, 'pp.value_si');
    expect(p.sql).toBe('pp.value_si >= ? AND pp.value_si < ?');
    expect(p.params).toEqual([10, 20]);
  });

  it('numeric simpleValue with a SI column → also matches the normalized value', () => {
    // An IDS measure value is in SI while the model may use project units, e.g.
    // IDS 1 m against an authored IFC length of 1000 mm stored as value_si = 1.
    const p = restrictionToSql('pp.value', { kind: 'simpleValue', value: '1' }, 'pp.value_si');
    expect(p.sql).toBe(
      '(pp.value = ? OR TRY_CAST(pp.value AS DOUBLE) BETWEEN ? AND ? OR pp.value_si BETWEEN ? AND ?)',
    );
    expect(p.params[0]).toBe('1');
    expect(p.params).toHaveLength(5);
    expect(p.params[3]).toBeCloseTo(0.999998, 9);
    expect(p.params[4]).toBeCloseTo(1.000002, 9);
  });

  it('numeric enumeration with a SI column → normalized match per member', () => {
    const p = restrictionToSql('pp.value', { kind: 'enumeration', values: ['1', '2'] }, 'pp.value_si');
    expect((p.sql.match(/value_si BETWEEN/g) ?? []).length).toBe(2);
    expect(p.params).toHaveLength(10);
  });
});

describe('facetToSql', () => {
  it('entity facet with predefined type resolves it through the IfcRelDefinesByType type', () => {
    const facet: IdsFacet = {
      kind: 'entity',
      name: { kind: 'simpleValue', value: 'IFCWALL' },
      predefinedType: { kind: 'simpleValue', value: 'SOLIDWALL' },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain('e.ifc_type = ?');
    // The value comes from the related type when the type defines one …
    expect(p.sql).toContain("dt.predicate = 'IfcRelDefinesByType'");
    expect(p.sql).toContain('dt.object = e.entity_id');
    expect(p.sql).toContain("upper(ty.predefined_type) <> 'NOTDEFINED'");
    // … and USERDEFINED falls back to the user-supplied type string.
    expect(p.sql).toContain('LEFT JOIN entity_attributes sa');
    expect(p.sql).toContain("'objecttype', 'elementtype', 'processtype', 'resourcetype'");
    expect(p.sql).toContain("= 'USERDEFINED'");
    // … and when no type defines one, from the entity's own materialized column.
    expect(p.sql).toContain('e.predefined_type = ?');
    // The name, then each case's enum and user string. IFCWALL exists in IFC2X3, so it matches
    // no mapping row and carries no mapping SQL or extra parameter.
    expect(p.params).toEqual(['IFCWALL', 'SOLIDWALL', 'SOLIDWALL', 'SOLIDWALL', 'SOLIDWALL']);
    expect(p.sql).not.toContain('m.ids_name');
  });

  // What ran a browser out of memory was not the number of joins but their nesting: a
  // correlated subquery inside another one, which DuckDB answers with a delimited join instead
  // of a streaming one. On a 22k-entity model holding 49 MiB of rows it exhausted 3.1 GiB.
  // Both properties below are the fix; neither is visible in a result, so only a test holds them.
  it('resolves the predefined type without nesting one correlated subquery in another', () => {
    const facetWith = (predefinedType: any): IdsFacet => ({
      kind: 'entity',
      name: { kind: 'simpleValue', value: 'IFCWALL' },
      predefinedType,
    });
    const typeEdges = (sql: string) => [...sql.matchAll(/IfcRelDefinesByType/g)].length;

    const simple = facetToSql(facetWith({ kind: 'simpleValue', value: 'SOLIDWALL' }));
    // One semi-join for "the type defines it", one anti-join for "no type does" — and no
    // reference to the outer row from inside either, which is what nesting would produce.
    expect(typeEdges(simple.sql)).toBe(2);
    expect(simple.sql).not.toContain('COALESCE');

    // An enumeration repeats its column once per value. The joins must not follow it: before
    // this, every extra value added another copy of the type lookup.
    const enumerated = facetToSql(facetWith({
      kind: 'enumeration',
      values: ['SOLIDWALL', 'PARTITIONING', 'USERDEFINED', 'ELEMENTEDWALL', 'PLUMBINGWALL'],
    }));
    expect(typeEdges(enumerated.sql)).toBe(2);
    expect(enumerated.sql.split('s.predefined_type = ?').length - 1).toBe(5);
  });

  it('non-Tier-1 attribute → EXISTS over entity_attributes, name bound', () => {
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'simpleValue', value: 'FamilyName' } };
    const p = facetToSql(facet);
    expect(p.sql).toContain('EXISTS (SELECT 1 FROM entity_attributes ea');
    expect(p.sql).toContain('lower(ea.attr_name) = lower(?)');
    expect(p.sql).toContain("ea.value != ''");
    expect(p.params).toEqual(['FamilyName']);
  });

  it('non-Tier-1 attribute with a value restriction binds name then value', () => {
    const facet: IdsFacet = {
      kind: 'attribute',
      name: { kind: 'simpleValue', value: 'Roles' },
      value: { kind: 'simpleValue', value: 'ARCHITECT' },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain('ea.value = ?');
    expect(p.params).toEqual(['Roles', 'ARCHITECT']);
  });

  it('attribute with a pattern name → any matching attribute name, value optional', () => {
    // attribute/pass-name_restrictions_will_match_any_result_1_3: `.*Name.*`
    // matches LayerSetName.
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'pattern', pattern: '.*Name.*' } };
    const p = facetToSql(facet);
    expect(p.sql).toContain('EXISTS (SELECT 1 FROM entity_attributes ea');
    expect(p.sql).toContain('regexp_full_match(ea.attr_name, ?)');
    expect(p.sql).toContain("ea.value != ''");
    expect(p.params).toEqual(['.*Name.*']);
  });

  it('attribute with an enumeration name → matches any of the listed attributes', () => {
    const facet: IdsFacet = {
      kind: 'attribute',
      name: { kind: 'enumeration', values: ['Name', 'Description'] },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain('(ea.attr_name = ? OR ea.attr_name = ?)');
    expect(p.params).toEqual(['Name', 'Description']);
  });

  it('attribute with a name restriction and a value binds name then value', () => {
    const facet: IdsFacet = {
      kind: 'attribute',
      name: { kind: 'enumeration', values: ['Name', 'Description'] },
      value: { kind: 'simpleValue', value: 'Foo' },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain('ea.value = ?');
    expect(p.params).toEqual(['Name', 'Description', 'Foo']);
  });

  it('attribute presence check for a known Tier-1 column', () => {
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'simpleValue', value: 'Tag' } };
    const p = facetToSql(facet);
    expect(p.sql).toBe("(e.tag IS NOT NULL AND e.tag != '')");
    expect(p.params).toEqual([]);
  });

  it('presence check on PredefinedType compares the column (NOTDEFINED stored as a real value)', () => {
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'simpleValue', value: 'PredefinedType' } };
    const p = facetToSql(facet);
    // NOTDEFINED/USERDEFINED are stored (not dropped), so the standard non-null
    // presence check is correct — an entity with PredefinedType=NOTDEFINED passes.
    expect(p.sql).toBe("(e.predefined_type IS NOT NULL AND e.predefined_type != '')");
    expect(p.params).toEqual([]);
  });

  it('property facet → every matching property set and property must satisfy', () => {
    const facet: IdsFacet = {
      kind: 'property',
      propertySet: { kind: 'simpleValue', value: 'Pset_WallCommon' },
      baseName: { kind: 'simpleValue', value: 'IsExternal' },
      value: { kind: 'simpleValue', value: 'TRUE' },
    };
    const p = facetToSql(facet);
    // Occurrence psets and type-inherited psets alike come from the
    // `effective_properties` view (which also applies occurrence-over-type).
    expect(p.sql).toContain('FROM effective_properties v');
    expect(p.sql).not.toContain('FROM pset_properties pp');
    // One matching pset must exist, no matching pset may lack a matching
    // property, and no matching property may fail the value.
    expect(p.sql).toContain('NOT (EXISTS');
    expect(p.sql).toContain('v.pset_name = ?');
    expect(p.sql).toContain('v.property_name = ?');
    expect(p.sql).toContain('w.property_name = ?');
    // A multi-valued property (one row per value) passes when ANY of its rows does
    expect(p.sql).toContain('w.property_name = v.property_name');
    expect(p.sql).toContain('w.value = ?');
    expect(p.params).toEqual([
      'Pset_WallCommon', 'Pset_WallCommon', 'IsExternal',
      'Pset_WallCommon', 'IsExternal', 'TRUE',
    ]);
  });

  it('property facet without a value requires a non-empty value', () => {
    const facet: IdsFacet = {
      kind: 'property',
      propertySet: { kind: 'simpleValue', value: 'Pset_WallCommon' },
      baseName: { kind: 'simpleValue', value: 'IsExternal' },
    };
    const p = facetToSql(facet);
    // An authored '' or a LOGICAL unknown is stored NULL, so a name-only
    // requirement needs `IS NOT NULL AND <> ''`.
    expect(p.sql).toContain("(w.value IS NOT NULL AND w.value <> '')");
    expect(p.params).toEqual([
      'Pset_WallCommon', 'Pset_WallCommon', 'IsExternal',
      'Pset_WallCommon', 'IsExternal',
    ]);
  });

  it('property facet → dataType is checked against the stored value type', () => {
    const facet: IdsFacet = {
      kind: 'property',
      propertySet: { kind: 'simpleValue', value: 'Foo_Bar' },
      baseName: { kind: 'simpleValue', value: 'Foo' },
      dataType: 'IFCLABEL',
      value: { kind: 'simpleValue', value: 'X' },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain('(w.data_type IS NULL OR upper(w.data_type) = upper(?))');
    // A non-measure value still compares against the authored text.
    expect(p.sql).toContain('w.value = ?');
    // pset (some set), pset + name (no set without the property), then pset +
    // name + the per-property check (data type, value) for the bad-property test.
    expect(p.params).toEqual(['Foo_Bar', 'Foo_Bar', 'Foo', 'Foo_Bar', 'Foo', 'IFCLABEL', 'X']);
  });

  it('property facet → a measure value compares the SI-normalized column', () => {
    const facet: IdsFacet = {
      kind: 'property',
      propertySet: { kind: 'simpleValue', value: 'Foo_Bar' },
      baseName: { kind: 'simpleValue', value: 'Foo' },
      dataType: 'IFCLENGTHMEASURE',
      value: { kind: 'simpleValue', value: '2' },
    };
    const p = facetToSql(facet);
    // mm-authored model values were converted to metres at ingest, so the IDS
    // value (in metres) is compared against value_si, not the authored text.
    expect(p.sql).toContain('w.value_si BETWEEN ? AND ?');
    expect(p.params.slice(0, 6)).toEqual(['Foo_Bar', 'Foo_Bar', 'Foo', 'Foo_Bar', 'Foo', 'IFCLENGTHMEASURE']);
    expect(p.params[6]).toBeCloseTo(1.999997, 9);
    expect(p.params[7]).toBeCloseTo(2.000003, 9);
  });

  it('classification facet → EXISTS over classifications view', () => {
    const facet: IdsFacet = {
      kind: 'classification',
      system: { kind: 'simpleValue', value: 'Uniclass 2015' },
      value: { kind: 'simpleValue', value: 'EF_25_10' },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain('EXISTS (SELECT 1 FROM classifications cl');
    expect(p.params).toEqual(['Uniclass 2015', 'EF_25_10']);
  });

  it('material facet with no value → EXISTS any material', () => {
    const p = facetToSql({ kind: 'material' });
    expect(p.sql).toContain('EXISTS (SELECT 1 FROM materials mat');
    expect(p.params).toEqual([]);
  });

  it('material facet with a value → name OR category match', () => {
    const p = facetToSql({
      kind: 'material',
      value: { kind: 'simpleValue', value: 'Foo' },
    });
    expect(p.sql).toContain('mat.name = ?');
    expect(p.sql).toContain('mat.category = ?');
    expect(p.params).toEqual(['Foo', 'Foo']);
  });

  it('partOf facet → transitive whole→part walk, entity is the part (object side only)', () => {
    const facet: IdsFacet = {
      kind: 'partOf',
      relation: 'IFCRELAGGREGATES',
      entity: { kind: 'entity', name: { kind: 'simpleValue', value: 'IFCBUILDINGSTOREY' } },
    };
    const p = facetToSql(facet);
    // One EXISTS per unrolled depth (PART_OF_DEPTH = 8).
    expect((p.sql.match(/EXISTS/g) ?? []).length).toBe(8);
    // The entity is the *object* of the first hop; the whole is its subject.
    expect(p.sql).toContain('t0.object = e.entity_id');
    expect(p.sql).not.toContain('t0.subject = e.entity_id');
    // Each successive hop walks object → subject and keeps the requested relation.
    expect(p.sql).toContain('lower(t0.predicate) = lower(?)');
    expect(p.sql).toContain('JOIN triples t1 ON t1.model_id = t0.model_id AND t1.object = t0.subject');
    // 1+…+8 = 36 relation binds, one whole-type bind per depth.
    expect(p.params.filter((x) => x === 'IFCRELAGGREGATES').length).toBe(36);
    expect(p.params.filter((x) => x === 'IFCBUILDINGSTOREY').length).toBe(8);
  });

  it('partOf facet without a relation restricts to the six supported relations', () => {
    const p = facetToSql({ kind: 'partOf', relation: '' });
    expect(p.sql).toContain('t0.predicate IN (?, ?, ?, ?, ?, ?)');
    expect(p.params.slice(0, 6)).toEqual([
      'IfcRelAggregates', 'IfcRelAssignsToGroup', 'IfcRelContainedInSpatialStructure',
      'IfcRelNests', 'IfcRelVoidsElement', 'IfcRelFillsElement',
    ]);
  });

  it('partOf whole predefinedType: USERDEFINED falls back to ObjectType', () => {
    const facet: IdsFacet = {
      kind: 'partOf',
      relation: 'IFCRELCONTAINEDINSPATIALSTRUCTURE',
      entity: {
        kind: 'entity',
        name: { kind: 'simpleValue', value: 'IFCSPACE' },
        predefinedType: { kind: 'simpleValue', value: 'BURROW' },
      },
    };
    const p = facetToSql(facet);
    expect(p.sql).toContain(
      "((w.predefined_type = ?) OR (upper(w.predefined_type) = 'USERDEFINED' AND (w.object_type = ?)))",
    );
    // First depth: relation, whole type, then enum + ObjectType value.
    expect(p.params.slice(0, 4)).toEqual([
      'IFCRELCONTAINEDINSPATIALSTRUCTURE', 'IFCSPACE', 'BURROW', 'BURROW',
    ]);
  });
});

describe('facetToValueSql', () => {
  it('attribute facet → the Tier-1 column itself, no params', () => {
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'simpleValue', value: 'Name' } };
    const v = facetToValueSql(facet);
    expect(v).toEqual({ sql: 'e.name', params: [] });
  });

  it('non-Tier-1 attribute → correlated subquery over entity_attributes', () => {
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'simpleValue', value: 'FamilyName' } };
    const v = facetToValueSql(facet);
    expect(v).not.toBeNull();
    // A SET/LIST attribute is stored one row per member, so the reported value
    // aggregates the members rather than picking an arbitrary one via LIMIT 1.
    expect(v!.sql).toContain("string_agg(ea.value, ', ') FROM entity_attributes ea");
    expect(v!.sql).toContain('lower(ea.attr_name) = lower(?)');
    expect(v!.sql).not.toContain('LIMIT 1');
    expect(v!.params).toEqual(['FamilyName']);
  });

  it('attribute with a non-simpleValue name → null (no scalar to report)', () => {
    const facet: IdsFacet = { kind: 'attribute', name: { kind: 'pattern', pattern: '.*' } };
    expect(facetToValueSql(facet)).toBeNull();
  });

  it('property facet → scalar value from the effective properties', () => {
    const facet: IdsFacet = {
      kind: 'property',
      propertySet: { kind: 'simpleValue', value: 'Pset_WallCommon' },
      baseName: { kind: 'simpleValue', value: 'IsExternal' },
    };
    const v = facetToValueSql(facet);
    expect(v).not.toBeNull();
    expect(v!.sql).toContain('SELECT v.value FROM effective_properties v');
    // pset + property name bound once.
    expect(v!.params).toEqual(['Pset_WallCommon', 'IsExternal']);
  });

  it('set-membership facets have no scalar value → null', () => {
    expect(facetToValueSql({ kind: 'material' })).toBeNull();
    expect(facetToValueSql({ kind: 'classification' })).toBeNull();
    expect(facetToValueSql({ kind: 'entity', name: { kind: 'simpleValue', value: 'IFCWALL' } })).toBeNull();
    expect(facetToValueSql({ kind: 'partOf', relation: 'IFCRELAGGREGATES' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// IFC2X3 occurrence/type mapping (BUG-3 / ADR 0001 D3)
// ---------------------------------------------------------------------------

describe('IFC2X3 occurrence/type mapping', () => {
  const entityFacet = (name: IdsValueRestriction): IdsFacet => ({ kind: 'entity', name });

  it('matches the specific class directly or as an IFC2X3 occurrence/type pair', () => {
    const p = facetToSql(entityFacet({ kind: 'simpleValue', value: 'IFCAIRTERMINAL' }));
    // Still matches an IFC4 IfcAirTerminal …
    expect(p.sql).toContain('e.ifc_type = ?');
    // … and, only in an IFC2X3 model, an IfcFlowTerminal typed by an IfcAirTerminalType.
    expect(p.sql).toContain("upper(e.ifc_schema) = 'IFC2X3'");
    expect(p.sql).toContain("('IFCAIRTERMINAL','IFCFLOWTERMINAL','IFCAIRTERMINALTYPE')");
    expect(p.sql).toContain('upper(e.ifc_type) = m.occurrence_class');
    expect(p.sql).toContain('upper(ty.ifc_type) = m.type_class');
    expect(p.params).toEqual(['IFCAIRTERMINAL', 'IFCAIRTERMINAL']);
  });

  it('applies a pattern restriction to the mapping table too, not only to ifc_type', () => {
    const p = facetToSql(entityFacet({ kind: 'pattern', pattern: 'IFCAIRTERMINAL' }));
    // Two regexp_full_match calls: one on the entity's class, one on the mapped name. This is
    // what lets a pattern or enumeration reach the mapping without a second regex engine.
    expect(p.sql.match(/regexp_full_match/g)).toHaveLength(2);
    expect(p.sql).toContain('regexp_full_match(m.ids_name, ?)');
  });

  it('carries every published row, so a class is never silently unmapped', () => {
    // The generated table is the contract: 57 rows over 11 occurrence classes.
    const rows = Object.entries(IFC2X3_TYPE_MAP);
    expect(rows).toHaveLength(57);
    expect(new Set(rows.map(([, [occurrence]]) => occurrence)).size).toBe(11);
    for (const [idsName, [occurrence, typeClass]] of rows) {
      expect(idsName).toMatch(/^IFC[A-Z0-9]+$/);
      expect(occurrence).toMatch(/^IFC[A-Z0-9]+$/);
      // Every row's type class is the IDS name plus TYPE, except where the schema disagrees —
      // which is exactly why the table is published rather than computed from the name.
      expect(typeClass).toMatch(/^IFC[A-Z0-9]+TYPE$/);
    }
    expect(IFC2X3_TYPE_MAP.IFCAIRTERMINAL).toEqual(['IFCFLOWTERMINAL', 'IFCAIRTERMINALTYPE']);
    expect(IFC2X3_TYPE_MAP.IFCPUMP).toEqual(['IFCFLOWMOVINGDEVICE', 'IFCPUMPTYPE']);
  });

  it('leaves a class IFC2X3 already has out of the mapping, and out of the SQL', () => {
    expect(IFC2X3_TYPE_MAP.IFCWALL).toBeUndefined();
    expect(IFC2X3_TYPE_MAP.IFCDOOR).toBeUndefined();
    // No mapping row can match, so the facet is spelled exactly as it was before the mapping
    // existed — not even a disjunction with a false branch, which would cost the scan its
    // filter pushdown on every facet in the run.
    const p = facetToSql(entityFacet({ kind: 'simpleValue', value: 'IFCWALL' }));
    expect(p.sql).toBe('e.ifc_type = ?');
  });

  it('narrows an enumeration to the rows it names', () => {
    const p = facetToSql(entityFacet({
      kind: 'enumeration',
      values: ['IFCWALL', 'IFCAIRTERMINAL'],
    }));
    expect(p.sql).toContain("('IFCAIRTERMINAL','IFCFLOWTERMINAL','IFCAIRTERMINALTYPE')");
    expect(p.sql).not.toContain('IFCPUMPTYPE');
  });

  it('narrows a pattern with the same translation the pattern match uses', () => {
    // IFCPUMP and IFCPIPESEGMENT are both mapped; IFCPUMP alone matches.
    const p = facetToSql(entityFacet({ kind: 'pattern', pattern: 'IFCP[AU]MP' }));
    expect(p.sql).toContain("('IFCPUMP','IFCFLOWMOVINGDEVICE','IFCPUMPTYPE')");
    expect(p.sql).not.toContain('IFCPIPESEGMENTTYPE');
  });
});
