/**
 * A parsed model as the rows of the DuckDB tables, one Arrow IPC stream per table. Needs no
 * database, so the parser's worker can do it: on a large model it takes seconds.
 */

import { tableFromArrays, tableToIPC } from 'apache-arrow';
import type { ParsedModel, IfcEntity, ShapeFacts } from '../parser/types.js';
import { canonicalizeGlobalId } from '../parser/guid.js';

type Table = ReturnType<typeof tableFromArrays>;
/** What the rows are made from. */
export type TableSource = Pick<ParsedModel, 'modelId' | 'entities' | 'triples' | 'schema'>;

/** Every table a model has rows in, in the order they are filled. */
export const TABLE_NAMES = ['entities', 'triples', 'pset_properties', 'entity_attributes'] as const;
export type TableName = typeof TABLE_NAMES[number];
/** Made ahead for `modelId`. Null is a table without rows. */
export interface PreparedTables { modelId: string; tables: Record<TableName, Uint8Array | null> }

/**
 * One table, serialized with our apache-arrow: duckdb bundles its own copy, and only bytes
 * may cross between the two. Null when it has no rows.
 */
export function tableBytes(name: TableName, model: TableSource): Uint8Array | null {
  const table = BUILDERS[name](model);
  return table.numRows === 0 ? null : tableToIPC(table, 'stream');
}

export function prepareTables(model: TableSource): PreparedTables {
  const tables = Object.fromEntries(TABLE_NAMES.map(n => [n, tableBytes(n, model)])) as PreparedTables['tables'];
  return { modelId: model.modelId, tables };
}

const BUILDERS: Record<TableName, (model: TableSource) => Table> = {
  entities: entitiesTable,
  triples: triplesTable,
  pset_properties: psetsTable,
  entity_attributes: entityAttributesTable,
};

// ---------------------------------------------------------------------------
// entities table
// ---------------------------------------------------------------------------

function entitiesTable(model: TableSource): Table {
  const modelIds:       string[]  = [];
  const entityIds:      number[]  = [];
  const ifcTypes:       string[]  = [];
  const names:          (string | null)[] = [];
  const globalIds:      (string | null)[] = [];
  const globalIdsCanon: (string | null)[] = [];
  const ifcSchemas:     (string | null)[] = [];
  const descriptions:   (string | null)[] = [];
  const objectTypes:    (string | null)[] = [];
  const tags:           (string | null)[] = [];
  const predefinedTypes:(string | null)[] = [];
  const longNames:      (string | null)[] = [];
  const identifications:(string | null)[] = [];
  const emptyAttrs:     (string | null)[] = [];
  // Nullable Float64 columns — a plain (number|null)[] so Arrow keeps a nullable
  // DOUBLE (a Float64Array can't hold null). Entities without geometry get null.
  const bMinX: (number | null)[] = [];
  const bMinY: (number | null)[] = [];
  const bMinZ: (number | null)[] = [];
  const bMaxX: (number | null)[] = [];
  const bMaxY: (number | null)[] = [];
  const bMaxZ: (number | null)[] = [];
  // Geometry statistics — nullable INTEGER, same population as the bbox columns.
  // Null (no geometry) and 0 (meshed to nothing) are deliberately distinct.
  const vertCounts:   (number | null)[] = [];
  const triCounts:    (number | null)[] = [];
  const uniqVerts:    (number | null)[] = [];
  const meshParts:    (number | null)[] = [];
  const shapes:       (ShapeFacts | null)[] = [];

  for (const [id, e] of model.entities) {
    if (e.type.toUpperCase().startsWith('IFCREL')) continue;
    modelIds.push(model.modelId);
    entityIds.push(id);
    ifcTypes.push(e.type);
    ifcSchemas.push(model.schema || null);
    names.push(e.name ?? null);
    globalIds.push(e.globalId ?? null);
    globalIdsCanon.push(canonicalizeGlobalId(e.globalId));
    descriptions.push(e.description ?? null);
    objectTypes.push(e.objectType ?? null);
    tags.push(e.tag ?? null);
    predefinedTypes.push(e.predefinedType ?? null);
    longNames.push(e.longName ?? null);
    identifications.push(e.identification ?? null);
    emptyAttrs.push(e.emptyAttrs?.length ? `,${e.emptyAttrs.join(',')},` : null);
    const bb = e.bbox ?? null;
    bMinX.push(bb ? bb[0] : null); bMinY.push(bb ? bb[1] : null); bMinZ.push(bb ? bb[2] : null);
    bMaxX.push(bb ? bb[3] : null); bMaxY.push(bb ? bb[4] : null); bMaxZ.push(bb ? bb[5] : null);
    vertCounts.push(e.vertexCount ?? null);
    triCounts.push(e.triangleCount ?? null);
    uniqVerts.push(e.uniqueVertexCount ?? null);
    meshParts.push(e.meshPartCount ?? null);
    shapes.push(e.shape ?? null);
  }

  const doubles = (get: (s: ShapeFacts) => number | null): (number | null)[] =>
    shapes.map(s => (s ? get(s) : null));

  return tableFromArrays({
    model_id:        modelIds,
    entity_id:       new Int32Array(entityIds),
    ifc_type:        ifcTypes,
    ifc_schema:      ifcSchemas,
    name:            names,
    global_id:       globalIds,
    global_id_canonical: globalIdsCanon,
    description:     descriptions,
    object_type:     objectTypes,
    tag:             tags,
    predefined_type: predefinedTypes,
    long_name:       longNames,
    identification:  identifications,
    empty_attrs:     emptyAttrs,
    bbox_min_x:      bMinX,
    bbox_min_y:      bMinY,
    bbox_min_z:      bMinZ,
    bbox_max_x:      bMaxX,
    bbox_max_y:      bMaxY,
    bbox_max_z:      bMaxZ,
    vertex_count:        vertCounts,
    triangle_count:      triCounts,
    unique_vertex_count: uniqVerts,
    mesh_part_count:     meshParts,
    shape_volume:              doubles(s => s.volume),
    shape_surface_area:        doubles(s => s.surfaceArea),
    shape_largest_side:        doubles(s => s.largestSide),
    shape_largest_upright:     doubles(s => s.largestUpright),
    shape_top_area:            doubles(s => s.topArea),
    shape_bottom_area:         doubles(s => s.bottomArea),
  });
}

// ---------------------------------------------------------------------------
// triples table
// ---------------------------------------------------------------------------

function triplesTable(model: TableSource): Table {
  const modelIds:   string[]  = [];
  const subjects:   number[]  = [];
  const predicates: string[]  = [];
  const objects:    number[]  = [];

  for (const t of model.triples) {
    modelIds.push(model.modelId);
    subjects.push(t.subject);
    predicates.push(t.predicate);
    objects.push(t.object);
  }

  return tableFromArrays({
    model_id:  modelIds,
    subject:   new Int32Array(subjects),
    predicate: predicates,
    object:    new Int32Array(objects),
  });
}

// ---------------------------------------------------------------------------
// pset_properties table
// Walk (occurrence): entity → IfcRelDefinesByProperties → IfcPropertySet → hasProperty → value
// Walk (type):       IFC*TYPE → hasPropertySet          → IfcPropertySet → hasProperty → value
// A complex property (IfcComplexProperty / IfcPhysicalComplexQuantity) and a
// reference value (IfcPropertyReferenceValue) are not supported by IDS, so they
// are skipped entirely rather than emitted as property rows.
// Predefined property sets (IfcDoorPanelProperties, …) have no property children;
// their schema attributes are the properties.
// See ADR-016.
// ---------------------------------------------------------------------------

/** IFC property kinds IDS cannot address, so they must never match a property facet. */
const UNSUPPORTED_PROPERTY_TYPES = new Set([
  'IFCCOMPLEXPROPERTY',
  'IFCPHYSICALCOMPLEXQUANTITY',
  'IFCPROPERTYREFERENCEVALUE',
]);

/**
 * IfcPreDefinedPropertySet subtypes. Unlike IfcPropertySet these carry no
 * IfcProperty children: each schema attribute *is* an IDS property, addressed by
 * its attribute name (property-facet.md "predefined properties are supported but
 * discouraged"). IDS test case pass/fail-predefined_properties_…_1_2/2_2.
 */
const PREDEFINED_PROPERTY_SETS = new Set([
  'IFCDOORLININGPROPERTIES',
  'IFCDOORPANELPROPERTIES',
  'IFCPERMEABLECOVERINGPROPERTIES',
  'IFCREINFORCEMENTDEFINITIONPROPERTIES',
  'IFCWINDOWLININGPROPERTIES',
  'IFCWINDOWPANELPROPERTIES',
]);

/** IfcRoot / IfcPreDefinedPropertySet bookkeeping attributes that are not properties. */
const PREDEFINED_PSET_SKIP = new Set(['globalid', 'ownerhistory', 'name', 'description']);

/** One property (attribute name + authored value) of a predefined property set. */
export interface PredefinedPropertyRow {
  name: string;
  value: string;
}

/**
 * The IDS-addressable properties of a predefined property set: its schema
 * attributes by name (PanelOperation, …), skipping IfcRoot bookkeeping fields,
 * references and attributes without a value.
 */
export function predefinedPropertyRows(pset: IfcEntity): PredefinedPropertyRow[] {
  const rows: PredefinedPropertyRow[] = [];
  for (const attr of pset.rawAttributes ?? []) {
    if (PREDEFINED_PSET_SKIP.has(attr.name.toLowerCase())) continue;
    const members = attr.values ?? (attr.value !== null ? [attr.value] : []);
    for (const rawVal of members) {
      if (rawVal === '' || rawVal.startsWith('#')) continue;
      rows.push({ name: attr.name, value: rawVal });
    }
  }
  return rows;
}

function psetsTable(model: TableSource): Table {
  const outEdges = buildOutEdges(model);

  const modelIds:   string[] = [];
  const entityIds:  number[] = [];
  const psetNames:  string[] = [];
  const propNames:  string[] = [];
  const values:     (string | null)[] = [];
  const valuesNum:  (number | null)[] = [];
  const valuesSi:   (number | null)[] = [];
  const units:      (string | null)[] = [];
  const dataTypes:  (string | null)[] = [];

  // Emit one row for a resolved leaf property/quantity. Complex and reference
  // properties are unsupported by IDS and produce no row.
  function emitProperty(entityId: number, psetName: string, propId: number): void {
    const propEntity = model.entities.get(propId);
    if (!propEntity) return;
    if (UNSUPPORTED_PROPERTY_TYPES.has(propEntity.type.toUpperCase())) return;

    const propName = propEntity.name;
    if (!propName) return;

    // Multi-valued properties (enumerated / list / bounded / table) contribute
    // one row per authored value, so the IDS property facet tests every value
    // (property-facet.md: with a simple IDS value, ANY IFC value may match).
    const multi = propEntity.propValues;
    if (multi && multi.length > 0) {
      for (const v of multi) {
        modelIds.push(model.modelId);
        entityIds.push(entityId);
        psetNames.push(psetName);
        propNames.push(propName);
        values.push(v.value);
        valuesNum.push(toNum(v.value));
        valuesSi.push(v.si ?? toNum(v.value));
        units.push(v.unit ?? null);
        dataTypes.push(v.measure ?? propEntity.propType ?? null);
      }
      return;
    }

    const rawVal = propEntity.propValue ?? propEntity.qtyValue ?? null;
    // SI-normalized value resolved at parse time (PB-B); fall back to the
    // authored number when no unit was resolvable so numeric queries still
    // work. Stored at full precision — display rounding is a UI concern.
    const siVal = propEntity.propValueSi ?? propEntity.qtyValueSi ?? toNum(rawVal);
    modelIds.push(model.modelId);
    entityIds.push(entityId);
    psetNames.push(psetName);
    propNames.push(propName);
    values.push(rawVal);
    valuesNum.push(toNum(rawVal));
    valuesSi.push(siVal);
    units.push(propEntity.propUnit ?? propEntity.qtyUnit ?? null);
    dataTypes.push(propEntity.propType ?? propEntity.qtyType ?? null);
  }

  /**
   * Emit one row per attribute of a predefined property set. Its attributes are
   * IDS-addressable by their schema name (PanelOperation, …); IfcRoot fields and
   * references carry no property value and are skipped. An attribute without a
   * value (empty or LOGICAL unknown) emits no row, like a value-less IfcProperty.
   */
  function emitPredefinedProperties(
    entityId: number,
    psetName: string,
    pset: IfcEntity,
  ): void {
    for (const { name, value: rawVal } of predefinedPropertyRows(pset)) {
      modelIds.push(model.modelId);
      entityIds.push(entityId);
      psetNames.push(psetName);
      propNames.push(name);
      values.push(rawVal);
      valuesNum.push(toNum(rawVal));
      // Predefined attributes are not unit-enriched at parse time, so the
      // authored number stands in for the SI value (no unit conversion).
      valuesSi.push(toNum(rawVal));
      units.push(null);
      dataTypes.push(null);
    }
  }

  for (const [entityId] of model.entities) {
    const edges = outEdges.get(entityId) ?? [];
    for (const { predicate, object: psetId } of edges) {
      // Occurrence psets (IfcRelDefinesByProperties) and type psets
      // (synthetic hasPropertySet from IfcTypeObject.HasPropertySets) both
      // resolve to an IfcPropertySet/IfcElementQuantity with hasProperty leaves.
      if (predicate !== 'IfcRelDefinesByProperties' && predicate !== 'hasPropertySet') continue;
      const psetEntity = model.entities.get(psetId);
      if (!psetEntity) continue;
      const psetName = psetEntity.name ?? psetEntity.type;

      if (PREDEFINED_PROPERTY_SETS.has(psetEntity.type.toUpperCase())) {
        emitPredefinedProperties(entityId, psetName, psetEntity);
        continue;
      }

      const propEdges = outEdges.get(psetId) ?? [];
      for (const { predicate: pp, object: propId } of propEdges) {
        if (pp !== 'hasProperty' && pp !== 'hasQuantity') continue;
        emitProperty(entityId, psetName, propId);
      }
    }
  }

  return tableFromArrays({
    model_id:      modelIds,
    entity_id:     new Int32Array(entityIds),
    pset_name:     psetNames,
    property_name: propNames,
    value:         values,
    // Plain (number|null)[] so Arrow encodes a nullable Float64 column —
    // a Float64Array cannot hold null.
    value_num:     valuesNum,
    value_si:      valuesSi,
    unit:          units,
    data_type:     dataTypes,
  });
}


// ---------------------------------------------------------------------------
// entity_attributes table
//
// One row per direct STEP attribute (from IfcEntity.rawAttributes) of each
// non-IfcRel entity, so IDS attribute facets can query attributes that aren't
// Tier-1 columns (IfcPerson.FamilyName, IfcOrganization.Roles, …). Positional
// fallbacks (`[n]`) are skipped — an IDS facet only ever names a schema
// attribute, never a bare index. Reference-only attributes (`ref` set, no
// scalar value) are stored with their display value so a presence check passes.
// ---------------------------------------------------------------------------

function entityAttributesTable(model: TableSource): Table {
  const modelIds:  string[] = [];
  const entityIds: number[] = [];
  const attrNames: string[] = [];
  // Always a string, never null: an absent attribute is stored as '' so the
  // Arrow column is unambiguously Utf8. `tableFromArrays` infers a column's type
  // from its values, and a leading run of nulls makes it guess Float64 — which
  // silently drops the whole (mostly-null) batch on insert. Empty-string is the
  // "missing" sentinel here; the facet SQL already treats `value != ''` as
  // presence, so this matches the intended semantics.
  const values:    string[] = [];

  for (const [id, e] of model.entities) {
    if (e.type.toUpperCase().startsWith('IFCREL')) continue;
    if (!e.rawAttributes) continue;
    for (const a of e.rawAttributes) {
      // Skip positional `[n]` fallbacks — not addressable by a named IDS facet.
      if (a.name.startsWith('[')) continue;
      // A SET/LIST attribute becomes ONE ROW PER MEMBER, from the untruncated
      // `values`. `a.value` is only an abbreviated display summary ("A, B (+7)"),
      // so matching against it would make an IDS facet like Roles='ARCHITECT'
      // fail on any list longer than four, and fail on every non-first member.
      // Fanning out means the facet's EXISTS finds the member directly.
      if (a.values) {
        for (const v of a.values) {
          if (v === '' || v === '$') continue;
          modelIds.push(model.modelId);
          entityIds.push(id);
          attrNames.push(a.name);
          values.push(v);
        }
        continue;
      }
      modelIds.push(model.modelId);
      entityIds.push(id);
      attrNames.push(a.name);
      // A reference-only attribute (`ref` set, no scalar) is still present —
      // store its `#id` chip label so a presence check passes; '' means absent.
      values.push(a.value ?? (a.ref !== null ? `#${a.ref}` : ''));
    }
  }

  return tableFromArrays({
    model_id:  modelIds,
    entity_id: new Int32Array(entityIds),
    attr_name: attrNames,
    value:     values,
  });
}

// ---------------------------------------------------------------------------
// Numeric coercion for value_num
// ---------------------------------------------------------------------------

/**
 * Coerce a raw STEP value string to a number for the typed `value_num` column.
 * Returns null for empty/non-numeric values (e.g. booleans `.T.`/`.F.`, labels).
 * Full unit/SI normalization is deferred to PB (ADR-009).
 */
function toNum(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Shared adjacency helpers
// ---------------------------------------------------------------------------

function buildOutEdges(model: TableSource): Map<number, Array<{ predicate: string; object: number }>> {
  const out = new Map<number, Array<{ predicate: string; object: number }>>();
  for (const t of model.triples) {
    let arr = out.get(t.subject);
    if (!arr) { arr = []; out.set(t.subject, arr); }
    arr.push({ predicate: t.predicate, object: t.object });
  }
  return out;
}
