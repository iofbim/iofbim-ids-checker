/**
 * Web Worker for large IFC file parsing via web-ifc WASM.
 *
 * Protocol (main thread → worker):
 *   { type: 'parse', buffer: ArrayBuffer, filename: string, bimUseProfile?: BimUseProfileId, wasmPath?: string, modelId?: string }
 *
 * Protocol (worker → main thread):
 *   { type: 'progress', percent: number, entitiesParsed: number }
 *   { type: 'part', entities: [id, entity][], triples: Triple[] }   before 'done', only when a modelId was given
 *   { type: 'done', entities: [id, entity][], triples: Triple[], schema: string, filename: string }
 *       with a modelId: what the parts left over
 *   { type: 'tables', prepared: PreparedTables | null }   after 'done', only when a modelId was given
 *   { type: 'error', message: string }
 */

import { IfcLoader } from './ifc-loader.js';
import { extractFromRecords } from './extractor.js';
import type { BimUseProfileId } from './bim-use-filter.js';
import type { IfcEntity, Triple } from './types.js';
import { inParts } from './in-parts.js';
import { prepareTables, type PreparedTables } from '../db/tables.js';

interface ParseMessage {
  type: 'parse';
  buffer: ArrayBuffer;
  filename: string;
  bimUseProfile?: BimUseProfileId;
  wasmPath?: string;
  /** The id its database rows are to have. */
  modelId?: string;
}

/**
 * What was parsed last, for an app whose own worker imports this one and has more to do with
 * it, such as saving it. Kept only when a modelId was given: whoever gives one ends the worker.
 */
export let parsed: { entities: [number, IfcEntity][]; triples: Triple[]; schema: string } | null = null;

self.onmessage = async (ev: MessageEvent<ParseMessage>) => {
  if (ev.data.type !== 'parse') return;

  const { buffer, filename, bimUseProfile = 'learning', wasmPath, modelId } = ev.data;

  try {
    const loader = new IfcLoader();
    await loader.init(wasmPath);

    const { records, schema, bboxes, geomStats } = await loader.load(
      new Uint8Array(buffer),
      (percent, parsed) => {
        self.postMessage({ type: 'progress', percent: Math.floor(percent * 0.9), entitiesParsed: parsed });
      },
    );
    loader.dispose();

    self.postMessage({ type: 'progress', percent: 90, entitiesParsed: records.length });

    const { entities, triples } = extractFromRecords(records, schema, filename, bimUseProfile, bboxes, geomStats);

    self.postMessage({ type: 'progress', percent: 100, entitiesParsed: entities.size });

    const entityEntries = [...entities.entries()];
    const triplesArr: Triple[] = triples;
    // Unpacking a large model takes the receiver a second, in one go if it comes in one message.
    const parts = modelId === undefined ? [{ entities: entityEntries, triples: triplesArr }] : inParts(entityEntries, triplesArr);
    parts.forEach((part, i) => {
      self.postMessage(i < parts.length - 1 ? { type: 'part', ...part } : { type: 'done', ...part, schema, filename });
    });

    // The model is on its way already; these are for the database, which is filled later.
    if (modelId === undefined) return;
    parsed = { entities: entityEntries, triples: triplesArr, schema };
    let prepared: PreparedTables | null = null;
    try { prepared = prepareTables({ modelId, entities, triples, schema }); } catch { /* made by whoever fills the database */ }
    const buffers = Object.values(prepared?.tables ?? {}).flatMap(b => (b ? [b.buffer as ArrayBuffer] : []));
    self.postMessage({ type: 'tables', prepared }, { transfer: buffers });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err) });
  }
};
