/**
 * Ingests a fully-parsed ParsedModel into DuckDB tables.
 *
 * Uses Apache Arrow RecordBatches for bulk insertion (10-50× faster than
 * row-by-row parameterised INSERTs for models with >10k entities).
 *
 * The function is idempotent — it drops existing rows for modelId first.
 */

import * as duckdb from '@duckdb/duckdb-wasm';
import type { ParsedModel } from '../parser/types.js';
import { getDb, setIngestPromise } from './client.js';
import { MATERIALIZED_TABLES } from './schema.js';
import { TABLE_NAMES, tableBytes, type PreparedTables } from './tables.js';

export { predefinedPropertyRows, type PredefinedPropertyRow } from './tables.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Ingest model into DuckDB asynchronously.
 * Registers an ingest promise via setIngestPromise() so queries can await it.
 * `prepared`: the rows as the parser's worker made them. Without them, or when they are of
 * another model, they are made here.
 */
export function ingestModel(model: ParsedModel, prepared?: Promise<PreparedTables | null>): void {
  const p = ingestModelAsync(model, prepared);
  setIngestPromise(model.modelId, p);
}

async function ingestModelAsync(model: ParsedModel, prepared?: Promise<PreparedTables | null>): Promise<void> {
  const made = await prepared?.catch(() => null);
  const ready = made?.modelId === model.modelId ? made.tables : null;
  const db = await getDb();
  const conn = await db.connect();
  try {
    await dropModelRows(conn, model.modelId);
    for (const name of TABLE_NAMES) {
      const bytes = ready ? ready[name] : tableBytes(name, model);
      if (bytes) await conn.insertArrowFromIPCStream(bytes, { name, create: false });
    }
    // classifications / materials / documents are SQL views over the base
    // tables above (ADR-016.1) — no per-model insert.
  } finally {
    await conn.close();
  }
}

// ---------------------------------------------------------------------------
// Drop existing rows
// ---------------------------------------------------------------------------

async function dropModelRows(conn: duckdb.AsyncDuckDBConnection, modelId: string): Promise<void> {
  const safe = modelId.replace(/'/g, "''");
  for (const t of MATERIALIZED_TABLES) {
    await conn.query(`DELETE FROM ${t} WHERE model_id = '${safe}'`);
  }
}
