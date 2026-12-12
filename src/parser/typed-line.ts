/**
 * Helpers for reading web-ifc `GetLine` typed line objects by **named attribute**
 * instead of positional STEP arg indices (ADR-009, PB-A).
 *
 * `IfcAPI.GetLine(modelID, expressID)` returns a plain object whose keys are the
 * schema attribute names (`Name`, `Tag`, `PredefinedType`, `LongName`, …). Each
 * value is one of:
 *
 *   - a measure/simple-value wrapper:  `{ value: 'Foo', type, name }`  (IfcLabel,
 *     IfcReal, IfcText, IfcIdentifier, IfcBoolean, IfcLengthMeasure, …). web-ifc
 *     0.0.77 spells measures `{ type: 4, _internalValue, _representationValue,
 *     name }` instead — see {@link isBoxed}.
 *   - an enum token:                   `{ type: 3 /* ENUM *\/, value: 'STANDARD' }`
 *   - a `Handle<T>`:                   `{ value: 123, type: 5 /* REF *\/ }`  (an
 *     express-ID reference to another line)
 *   - a nested array (SET / LIST)
 *   - `null` (`$`) or `undefined` (`*`, derived)
 *
 * Because attributes are read by name, the same code is correct across
 * IFC2X3 / IFC4 / IFC4X3 — there is no `[7]/[8]/[9]` Tag guessing or
 * "scan the last four args for an enum" PredefinedType heuristic.
 *
 * With one exception, which {@link readRenamedString} handles: where IFC *renamed* an
 * attribute between schemas, web-ifc presents the name the file's own schema uses, so a
 * by-name read of the IFC4 name finds nothing in an IFC2X3 model. Reading by name is
 * schema-robust about attribute *order*, not about attribute *names*.
 */

/** A web-ifc typed line object as returned by `GetLine` (named attributes). */
export type TypedLine = Record<string, unknown> & { expressID?: number; type?: number };

/**
 * True for every envelope web-ifc returns for values, enums and handles:
 *   - `{ value, type }`                                          strings / labels / enums / refs
 *   - `{ type: 4, _internalValue, _representationValue, name }`  measures (IfcReal, …)
 *     (web-ifc 0.0.77 emits this second shape for measures instead of `value`)
 */
function isBoxed(
  v: unknown,
): v is { value?: unknown; _internalValue?: unknown; _representationValue?: unknown; type?: number } {
  return (
    typeof v === 'object' && v !== null &&
    ('value' in v || '_internalValue' in v || '_representationValue' in v)
  );
}

/**
 * Unwrap a typed attribute to its primitive value.
 *   wrapper/enum/handle → its `.value`;  primitive → itself;  null/$ → null.
 * Handles (refs) return their numeric express ID — callers that want a *field*
 * value should use {@link readString} / {@link readEnum}, which reject refs.
 */
export function unwrap(attr: unknown): unknown {
  if (attr === null || attr === undefined) return null;
  if (isBoxed(attr)) {
    // A measure token carries its authored literal in `_internalValue`; keep that
    // spelling ("42.") over the JS number so precision/formatting survive.
    return attr.value ?? attr._internalValue ?? attr._representationValue ?? null;
  }
  return attr;
}

/**
 * Read a string-ish attribute (IfcLabel / IfcText / IfcIdentifier) as a plain
 * string. Returns null for missing values, refs (handles), and empty strings.
 */
export function readString(line: TypedLine | undefined, key: string): string | null {
  if (!line) return null;
  const raw = line[key];
  if (raw === null || raw === undefined) return null;
  // A Handle (REF token, type 5) is an express-ID reference, never a field value.
  if (isBoxed(raw) && raw.type === 5 /* REF */) return null;
  const v = unwrap(raw);
  if (v === null || typeof v === 'object') return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/**
 * The IFC value type name a boxed attribute carries (e.g. `IFCLENGTHMEASURE`,
 * `IFCLABEL`, `IFCMASSMEASURE`). web-ifc stores this in the wrapper's `name`
 * field; it is what an IDS `dataType` is compared against. Returns null when the
 * attribute is absent or is not a typed value box.
 */
export function readValueType(line: TypedLine | undefined, key: string): string | null {
  if (!line) return null;
  const raw = line[key];
  // A list-valued property (enumerated / list / table) boxes each member; the
  // first typed member gives the list's type.
  const box = Array.isArray(raw) ? raw.find(isBoxed) : raw;
  if (!isBoxed(box)) return null;
  const name = (box as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() !== '' ? name.trim().toUpperCase() : null;
}

/** Whether a string attribute is authored as an empty (or blank) string, which readString returns as null */
export function isEmptyString(line: TypedLine | undefined, key: string): boolean {
  if (!line) return false;
  const raw = line[key];
  if (raw === null || raw === undefined) return false;
  if (isBoxed(raw) && raw.type === 5 /* REF */) return false;
  const v = unwrap(raw);
  return typeof v === 'string' && v.trim() === '';
}

/**
 * Attributes IFC renamed between schemas, keyed by the name IFC4 onwards uses, with the
 * older names that mean the same thing.
 *
 * Keep this small and evidence-led: the positional reads are overwhelmingly right (205 of
 * 214 IFC2X3 conformance cases passed before this map existed), so only attributes that are
 * read **by name** and that IFC actually renamed belong here. Should it grow past a dozen
 * entries, that is the signal to read a real IFC2X3 attribute table instead
 * (ADR 0001 D4 in the IDS tool repository).
 */
const RENAMED_ATTRIBUTES: Record<string, readonly string[]> = {
  // IfcExternalReference.Identification — IfcClassificationReference, IfcDocumentReference and
  // IfcLibraryReference — was `ItemReference` in IFC2X3. Without the alias every IFC2X3
  // classification code reads as null, so `entities.identification` is NULL and an IDS
  // classification facet matching on a code can never pass.
  Identification: ['ItemReference'],
};

/**
 * {@link readString}, also trying the names older schemas used for the same attribute.
 * Use it for any curated field whose attribute IFC has renamed.
 */
export function readRenamedString(line: TypedLine | undefined, key: string): string | null {
  const direct = readString(line, key);
  if (direct !== null) return direct;
  for (const older of RENAMED_ATTRIBUTES[key] ?? []) {
    const aliased = readString(line, older);
    if (aliased !== null) return aliased;
  }
  return null;
}

/**
 * Read an enum attribute (PredefinedType, …) as its literal name.
 *
 * `NOTDEFINED` / `USERDEFINED` are valid IFC enum values and are returned as-is
 * (the attribute *is* defined in the IFC sense) — they are not dropped. Only a
 * genuinely absent (`$`) attribute yields null.
 */
export function readEnum(line: TypedLine | undefined, key: string): string | null {
  return readString(line, key);
}

/** Express ID a Handle attribute points to, or null when absent / not a ref. */
export function readRef(line: TypedLine | undefined, key: string): number | null {
  if (!line) return null;
  const raw = line[key];
  if (!isBoxed(raw)) return null;
  const v = raw.value;
  return typeof v === 'number' ? v : null;
}

/**
 * Read a boxed value as its display string plus the wrapper's IFC type name
 * (e.g. "IFCLENGTHMEASURE"), or null when the attribute is absent or a
 * reference. The type name drives per-value SI normalization for multi-valued
 * properties, whose measure wrapper web-ifc drops from the positional args.
 */
export function readTypedValue(attr: unknown): { value: string; measure: string | null } | null {
  if (attr === null || attr === undefined) return null;
  if (isBoxed(attr) && attr.type === 5 /* REF */) return null;
  const v = unwrap(attr);
  if (v === null || typeof v === 'object') return null;
  if (typeof v === 'boolean') return { value: v ? 'TRUE' : 'FALSE', measure: null };
  const s = String(v).trim();
  if (s === '') return null;
  const name = isBoxed(attr) ? (attr as { name?: unknown }).name : undefined;
  return { value: s, measure: typeof name === 'string' ? name.toUpperCase() : null };
}
