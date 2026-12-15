/**
 * IDS specification evaluation over DuckDB (P5, ADR-007 single SQL engine).
 *
 * For one specification, per model:
 *   1. Applicability = AND of every applicability facet predicate → the
 *      in-scope entity set.
 *   2. For each applicable entity, evaluate each requirement facet as a boolean
 *      SQL column, then classify pass/fail per cardinality:
 *        required   → predicate must be TRUE
 *        prohibited → predicate must be FALSE
 *        optional   → TRUE, or the facet's subject is absent (anc${i}: see facetAnchorSql)
 *
 * All facet values are bound params (facet-sql.ts). The whole spec runs as one
 * SELECT per model returning (entity_id, ifc_type, name, req0, req1, …) so a
 * single round-trip classifies every applicable entity.
 */

import { getDb, awaitIngest } from '../db/client.js';
import { facetAnchorSql, facetToSql, facetToValueSql } from './facet-sql.js';
import type { SqlContext } from './facet-sql.js';
import type { IdsSpecification, SpecResult, EntityOutcome, FailureReason, Uid, RequirementCheck } from './types.js';
import type * as duckdb from '@duckdb/duckdb-wasm';

const uid = (modelId: string, entityId: number): Uid => `${modelId}:${entityId}`;

/**
 * The IFC schema a loaded model declares, upper case, or undefined when it cannot be read as
 * a single value. Memoized: `modelId` is a content hash, so a model that is dropped and
 * ingested again is the same file, and a spec-per-model lookup would otherwise repeat this
 * for every specification in the document.
 *
 * Only ever used to leave SQL out ({@link SqlContext}), so a miss costs speed, not meaning.
 */
const _schemaByModel = new Map<string, string | undefined>();

async function sqlContextFor(db: duckdb.AsyncDuckDB, modelId: string): Promise<SqlContext> {
  if (!_schemaByModel.has(modelId)) {
    let schema: string | undefined;
    try {
      const conn = await db.connect();
      try {
        const stmt = await conn.prepare(
          'SELECT DISTINCT upper(ifc_schema) AS s FROM entities WHERE model_id = ? LIMIT 2',
        );
        try {
          const rows = (await stmt.query(modelId)).toArray() as { s: unknown }[];
          // Two rows means the model disagrees with itself; none means it is not loaded yet.
          // Either way the schema is unknown, and the predicate stays the general one.
          if (rows.length === 1 && rows[0]?.s != null) schema = String(rows[0].s);
        } finally {
          await stmt.close();
        }
      } finally {
        await conn.close();
      }
    } catch {
      schema = undefined; // an unreadable schema is not a reason to fail the check
    }
    _schemaByModel.set(modelId, schema);
  }
  const schema = _schemaByModel.get(modelId);
  // `exactOptionalPropertyTypes`: an unknown schema is an absent key, not an explicit
  // undefined — the two must read the same to every caller that checks for one.
  return schema === undefined ? {} : { ifcSchema: schema };
}

/** Forget a model's cached schema (call when a model is unloaded). */
export function forgetModelSqlContext(modelId: string): void {
  _schemaByModel.delete(modelId);
}

/**
 * Validate one specification against the given models. Entities with no
 * applicable match in any model produce an empty (but valid) result.
 */
export async function evaluateSpec(
  spec: IdsSpecification,
  modelIds: string[],
): Promise<SpecResult> {
  const t0 = performance.now();

  // Precompute requirement labels once (model-independent).
  const reqLabels = spec.requirements.map((r) => requirementLabel(r.facet, r.cardinality));

  // A facet this build does not understand is not a check that finds nothing — it is a check
  // that did not happen. Settled before a database is even opened, so that no part of the
  // specification reports a verdict the rest of it cannot stand behind.
  const unsupported = [...spec.applicability, ...spec.requirements.map((r) => r.facet)]
    .filter((f) => f.kind === 'unsupported')
    .map((f) => (f as { element: string }).element);
  if (unsupported.length > 0) {
    const names = [...new Set(unsupported)].map((e) => `"${e}"`).join(', ');
    return notEvaluated(
      spec,
      reqLabels,
      `This specification uses ${unsupported.length === 1 ? 'a facet' : 'facets'} this version ` +
        `does not support (${names}), so it was not checked.`,
      performance.now() - t0,
    );
  }

  const db = await getDb();
  await Promise.all(modelIds.map((m) => awaitIngest(m)));

  const applicable: Uid[] = [];
  const passed: Uid[] = [];
  const failed: Uid[] = [];
  const outcomes: Record<Uid, EntityOutcome> = {};

  /** Errors from the queries themselves, one per model that failed. */
  const queryErrors: string[] = [];

  for (const modelId of modelIds) {
    const ctx = await sqlContextFor(db, modelId);
    const conn = await db.connect();
    try {
      const { sql, params } = buildSpecSql(spec, modelId, ctx);
      const stmt = await conn.prepare(sql);
      try {
        const res = await stmt.query(...params);
        for (const raw of res.toArray()) {
          const row = raw as Record<string, unknown>;
          const eid = Number(row['entity_id']);
          const u = uid(modelId, eid);
          applicable.push(u);

          const failures: FailureReason[] = [];
          const checks: RequirementCheck[] = [];
          spec.requirements.forEach((req, i) => {
            const ok = Boolean(row[`req${i}`]);
            // Optional: absent is fine, present must match
            const satisfied = req.cardinality === 'prohibited' ? !ok : req.cardinality === 'optional' ? ok || !row[`anc${i}`] : ok;
            // `val${i}` is only present when the facet has a scalar value.
            const hasVal = `val${i}` in row;
            const rawVal = row[`val${i}`];
            const reason: FailureReason = {
              requirement: reqLabels[i] ?? `requirement ${i}`,
              expected: expectationText(req.cardinality),
              found: hasVal ? (rawVal == null ? null : String(rawVal)) : undefined,
            };
            checks.push({ ...reason, index: i, passed: satisfied });
            if (!satisfied) failures.push(reason);
          });

          outcomes[u] = {
            uid: u,
            ifcType: String(row['ifc_type'] ?? ''),
            name: row['name'] == null ? null : String(row['name']),
            failures,
            checks,
          };
          if (failures.length === 0) passed.push(u);
          else failed.push(u);
        }
      } finally {
        await stmt.close();
      }
    } catch (err) {
      // Logged for a developer and carried on the result for the user. Without the second
      // half, a thrown query left an empty result whose cardinality an optional or prohibited
      // specification reports as a pass: an error wearing a verdict's clothes.
      console.error(`[ids] spec "${spec.name}" failed for model ${modelId}:`, err);
      queryErrors.push(err instanceof Error ? err.message : String(err));
    } finally {
      await conn.close();
    }
  }

  if (queryErrors.length > 0) {
    const detail = [...new Set(queryErrors)].join('; ');
    return notEvaluated(
      spec,
      reqLabels,
      `The check could not run: ${detail}. Nothing about this specification was verified.`,
      performance.now() - t0,
      // Entities found before the failure are deliberately dropped: a partial applicable list
      // invites exactly the reading this whole change exists to prevent.
    );
  }

  const card = specCardinalityVerdict(spec.cardinality, applicable.length);

  return {
    specId: spec.id,
    applicable,
    passed,
    failed,
    outcomes,
    requirements: reqLabels,
    cardinalitySatisfied: card.satisfied,
    cardinalityReason: card.reason,
    durationMs: performance.now() - t0,
  };
}

/**
 * Evaluate the specification's own cardinality against the applicable count.
 *   required   → ≥1 applicable entity, else FAIL
 *   prohibited → 0 applicable entities, else FAIL
 *   optional   → always satisfied (zero applicable is a vacuous pass)
 */
function specCardinalityVerdict(
  cardinality: string,
  applicableCount: number,
): { satisfied: boolean; reason?: string } {
  switch (cardinality) {
    case 'prohibited':
      return applicableCount === 0
        ? { satisfied: true }
        : { satisfied: false, reason: `Prohibited, but ${applicableCount} applicable entit${applicableCount === 1 ? 'y' : 'ies'} found.` };
    case 'optional':
      return { satisfied: true };
    default: // required
      return applicableCount > 0
        ? { satisfied: true }
        : { satisfied: false, reason: 'Required, but no applicable entity found in the model.' };
  }
}

/**
 * How far a document check is: `done` of `total` specifications finished and
 * `current` the one running (its name), with `percent` = done / total.
 */
export interface CheckProgress {
  done: number;
  total: number;
  current: string;
  percent: number;
}

/** Called before each specification runs, and once more when all are done (`current` empty). */
export type CheckProgressHandler = (progress: CheckProgress) => void;

const progressOf = (done: number, total: number, current: string): CheckProgress =>
  ({ done, total, current, percent: Math.round((100 * done) / Math.max(1, total)) });

/**
 * Run every specification in a document, one at a time; returns results keyed
 * by specId. `onProgress` hears which specification is running, so a UI can
 * show "checking i of N". The first one also waits for each model's ingest, so
 * a just-loaded large model can hold it for a while.
 */
export async function evaluateDocument(
  specs: IdsSpecification[],
  modelIds: string[],
  onProgress?: CheckProgressHandler,
): Promise<Record<string, SpecResult>> {
  const out: Record<string, SpecResult> = {};
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    onProgress?.(progressOf(i, specs.length, spec.name));
    out[spec.id] = await evaluateSpec(spec, modelIds);
  }
  onProgress?.(progressOf(specs.length, specs.length, ''));
  return out;
}

// ---------------------------------------------------------------------------
// SQL assembly
// ---------------------------------------------------------------------------

/**
 * Build the single per-model SELECT: applicable entities as rows, one boolean
 * column per requirement. Applicability facets are ANDed into the WHERE clause;
 * requirement predicates become SELECT-list boolean expressions.
 */
function buildSpecSql(
  spec: IdsSpecification,
  modelId: string,
  ctx: SqlContext = {},
): { sql: string; params: unknown[] } {
  // DuckDB binds `?` left-to-right across the whole SQL *text*. The SELECT list
  // (requirement predicates) is emitted BEFORE the WHERE clause, so requirement
  // params must come first, then the WHERE's model_id, then applicability params.
  // Each requirement contributes its pass/fail boolean column, and — when the
  // facet resolves to a scalar — a `val${i}` column with the entity's actual
  // value. Both are emitted in the SELECT list, so their params come first (in
  // text order: req${i} then its val${i}) before the WHERE clause's params.
  const reqCols: string[] = [];
  const reqParams: unknown[] = [];
  spec.requirements.forEach((req, i) => {
    const p = facetToSql(req.facet, ctx);
    // CASE WHEN … THEN true ELSE false so the boolean is materialized per row.
    reqCols.push(`CASE WHEN (${p.sql}) THEN true ELSE false END AS req${i}`);
    reqParams.push(...p.params);

    const v = facetToValueSql(req.facet);
    if (v) {
      reqCols.push(`(${v.sql}) AS val${i}`);
      reqParams.push(...v.params);
    }

    // Optional requirements also need to know whether their subject is there at all
    if (req.cardinality === 'optional') {
      const a = facetAnchorSql(req.facet, ctx);
      reqCols.push(`CASE WHEN (${a.sql}) THEN true ELSE false END AS anc${i}`);
      reqParams.push(...a.params);
    }
  });

  const applParts: string[] = [];
  const applParams: unknown[] = [];
  for (const facet of spec.applicability) {
    const p = facetToSql(facet, ctx);
    applParts.push(`(${p.sql})`);
    applParams.push(...p.params);
  }
  const applWhere = applParts.length > 0 ? applParts.join(' AND ') : '1=1';

  const selectList = ['e.entity_id', 'e.ifc_type', 'e.name', ...reqCols].join(', ');

  const sql = `
    SELECT ${selectList}
    FROM entities e
    WHERE e.model_id = ?
      AND (${applWhere})
  `;

  // Text order: SELECT-list params, then model_id, then applicability params.
  return { sql, params: [...reqParams, modelId, ...applParams] };
}

/**
 * The result of a specification that was not evaluated.
 *
 * `cardinalitySatisfied` is false on purpose. An optional specification's cardinality is
 * satisfied by anything at all, and a prohibited one's by nothing at all, so leaving the
 * cardinality to speak for an empty result is what let an error read as a pass.
 */
function notEvaluated(
  spec: IdsSpecification,
  requirements: string[],
  error: string,
  durationMs: number,
): SpecResult {
  return {
    specId: spec.id,
    applicable: [],
    passed: [],
    failed: [],
    outcomes: {},
    requirements,
    cardinalitySatisfied: false,
    error,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

function requirementLabel(facet: import('./types.js').IdsFacet, cardinality: string): string {
  const prefix = cardinality === 'prohibited' ? 'No ' : '';
  switch (facet.kind) {
    case 'entity':
      return `${prefix}Entity ${rLabel(facet.name)}`;
    case 'attribute':
      return `${prefix}Attribute ${rLabel(facet.name)}`;
    case 'property':
      return `${prefix}Property ${rLabel(facet.propertySet)}.${rLabel(facet.baseName)}`;
    case 'classification':
      return `${prefix}Classification ${facet.system ? rLabel(facet.system) : ''}`.trim();
    case 'material':
      return `${prefix}Material ${facet.value ? rLabel(facet.value) : ''}`.trim();
    case 'partOf':
      return `${prefix}Part of ${facet.relation || 'relation'}`;
    case 'unsupported':
      return `Unsupported facet "${facet.element}"`;
  }
}

function rLabel(r: import('./types.js').IdsValueRestriction | undefined): string {
  if (!r) return 'any';
  switch (r.kind) {
    case 'simpleValue': return r.value;
    case 'enumeration': return r.values.join('|');
    case 'pattern':     return `/${r.pattern}/`;
    case 'bounds':      return `[${r.min ?? ''}..${r.max ?? ''}]`;
    case 'length':      return r.length != null ? `length ${r.length}` : `length ${r.minLength ?? ''}..${r.maxLength ?? ''}`;
  }
}

function expectationText(cardinality: string): string {
  switch (cardinality) {
    case 'prohibited': return 'must NOT be present';
    case 'optional':   return 'optional';
    default:           return 'required';
  }
}
