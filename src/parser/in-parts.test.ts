import { expect, it } from 'vitest';
import { inParts } from './in-parts.js';
import type { IfcEntity, Triple } from './types.js';

it('splits a model into parts that together are the model', () => {
  const entities = Array.from({ length: 7 }, (_, i): [number, IfcEntity] => [i, { id: i } as IfcEntity]);
  const triples = Array.from({ length: 5 }, (_, i): Triple => ({ subject: i, predicate: 'p', object: i }));
  const parts = inParts(entities, triples, 3);
  expect(Math.max(...parts.map(p => p.entities.length + p.triples.length))).toBe(3);
  expect(parts.flatMap(p => p.entities)).toEqual(entities);
  expect(parts.flatMap(p => p.triples)).toEqual(triples);
});

it('has one part for an empty model, which says it is done', () => {
  expect(inParts([], [])).toEqual([{ entities: [], triples: [] }]);
});
