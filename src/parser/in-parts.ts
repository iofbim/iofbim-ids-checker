import type { IfcEntity, Triple } from './types.js';

export interface ModelPart { entities: [number, IfcEntity][]; triples: Triple[] }

/** A model as messages no larger than `size` entities or triples, in order. At least one. */
export function inParts(entities: [number, IfcEntity][], triples: Triple[], size = 10_000): ModelPart[] {
  const out: ModelPart[] = [];
  for (let i = 0; i < entities.length; i += size) out.push({ entities: entities.slice(i, i + size), triples: [] });
  for (let i = 0; i < triples.length; i += size) out.push({ entities: [], triples: triples.slice(i, i + size) });
  return out.length > 0 ? out : [{ entities: [], triples: [] }];
}
